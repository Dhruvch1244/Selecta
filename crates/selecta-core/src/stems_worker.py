# Selecta stem worker. Runs inside Selecta's private Python env (see stems.rs).
#
# One long-lived process: the model loads once (2-5 s), then each job is a
# JSON line on stdin, {"id", "path", "out"}, answered by one JSON line on
# stdout. Only the vocal stem is written: the app derives the instrumental as
# (original - vocals) at load time, so the full mix stays the untouched
# original and the files on disk stay small.
#
# Besides the audio it returns the vocal loudness envelope (10 frames/s, dB),
# which the planner uses to find acapella phrases and avoid vocal clashes.

import json
import math
import os
import sys
import time

import numpy as np
import soundfile as sf
import torch
from demucs.apply import apply_model
from demucs.audio import AudioFile
from demucs.pretrained import get_model


def say(obj):
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()


def write_ogg(path, data, rate):
    # libsndfile's Vorbis encoder segfaults on one large write (seen with a
    # 3-minute track); feeding it in small blocks is the known workaround.
    tmp = path + ".part"
    with sf.SoundFile(tmp, "w", rate, data.shape[1], format="OGG", subtype="VORBIS") as f:
        for i in range(0, len(data), 8192):
            f.write(np.ascontiguousarray(data[i : i + 8192], dtype=np.float32))
    os.replace(tmp, path)  # never leave a half-written stem under the real name


class DevicePicker:
    """The GPU, unless it is crawling *right now*.

    A laptop GPU can be power- or heat-capped to a fraction of its clocks
    (measured: a GTX 1650 Ti ran htdemucs at 0.2x realtime at 300 MHz, and at
    9x an evening later; its CPU does 2.4x). So a short clip is timed on the
    GPU before each song, and only a slow one sends the song to the CPU.
    Nothing is kept between runs: a remembered CPU speed once kept a healthy
    GPU idle.
    """

    SLOW = 1.5  # x realtime
    RETRY = 4  # songs on the CPU before a slow GPU is tried again

    def __init__(self, has_cuda, probe):
        self.has_cuda = has_cuda
        self.probe = probe  # () -> the GPU's speed on a short clip, x realtime
        self.speed = {}
        self.wait = 0

    def pick(self):
        if not self.has_cuda:
            return "cpu"
        if self.wait > 0:
            self.wait -= 1
            return "cpu"
        # The first clip also pays for starting CUDA: a slow one gets a second go.
        if self.fast(self.probe()) or self.fast(self.probe()):
            return "cuda"
        self.wait = self.RETRY - 1
        return "cpu"

    def fast(self, v):
        return v >= min(self.SLOW, self.speed.get("cpu", self.SLOW))

    def record(self, device, audio_sec, took):
        self.speed[device] = audio_sec / max(took, 1e-3)


def exit_with_parent():
    """Quit when the app that started us is gone, even mid-track. A killed
    app never closes our stdin cleanly, and orphaned workers kept the GPU
    at 100% for minutes, each one slowing every other separation."""
    import threading

    parent = os.getppid()

    def watch():
        while True:
            time.sleep(2)
            if os.getppid() != parent:
                os._exit(0)

    threading.Thread(target=watch, daemon=True).start()


def main():
    exit_with_parent()
    # Background work: the app's audio and frames come first.
    try:
        os.nice(10)
    except (AttributeError, OSError):
        pass
    has_cuda = torch.cuda.is_available()
    torch.set_num_threads(max(1, (os.cpu_count() or 2) - 2))  # leave room for the app and audio
    model = get_model("htdemucs")
    model.eval()
    vi = model.sources.index("vocals")
    di = model.sources.index("drums")

    def probe():
        clip = torch.randn(1, model.audio_channels, model.samplerate * 8) * 0.1
        t0 = time.time()
        try:
            with torch.no_grad():
                apply_model(model, clip, device="cuda", split=True, overlap=0.1, progress=False)
        except torch.cuda.OutOfMemoryError:
            torch.cuda.empty_cache()
            return 0.0
        return 8 / max(time.time() - t0, 1e-3)

    picker = DevicePicker(has_cuda, probe)
    say({"ready": True, "device": "cuda" if has_cuda else "cpu", "model": "htdemucs"})
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        job = json.loads(line)
        try:
            wav = AudioFile(job["path"]).read(streams=0, samplerate=model.samplerate, channels=model.audio_channels)
            ref = wav.mean(0)
            mu, sd = ref.mean(), ref.std() + 1e-8
            device = picker.pick()
            t0 = time.time()
            with torch.no_grad():
                try:
                    src = apply_model(model, ((wav - mu) / sd)[None], device=device, split=True, overlap=0.1, progress=False)[0]
                except torch.cuda.OutOfMemoryError:
                    torch.cuda.empty_cache()
                    device = "cpu"
                    src = apply_model(model, ((wav - mu) / sd)[None], device=device, split=True, overlap=0.1, progress=False)[0]
            picker.record(device, wav.shape[-1] / model.samplerate, time.time() - t0)
            voc = (src[vi] * sd + mu).cpu().numpy().T  # (n, 2)
            write_ogg(job["out"], voc, model.samplerate)
            if job.get("drums"):
                # The drums too: with the kick out of the rest, its low end is
                # the bassline alone (drum swaps, clean bass swaps).
                write_ogg(job["drums"], (src[di] * sd + mu).cpu().numpy().T, model.samplerate)
            hop = model.samplerate // 10
            mono = voc.mean(1)
            n = len(mono) // hop
            frames = mono[: n * hop].reshape(n, hop)
            rms = np.sqrt((frames**2).mean(1) + 1e-12)
            env = [round(max(-80.0, 20 * math.log10(r)), 1) for r in rms]
            say({"id": job["id"], "ok": True, "env": env, "device": device, "speed": round(picker.speed[device], 2)})
        except Exception as e:  # one bad file must not kill the worker
            say({"id": job["id"], "ok": False, "error": f"{type(e).__name__}: {e}"})


if __name__ == "__main__":
    main()
