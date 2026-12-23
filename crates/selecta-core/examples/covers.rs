//! Look up songs' own covers and say how many were found.
//! Reads "id<TAB>artist<TAB>title<TAB>seconds" lines, writes ID.jpg into the folder given.
use std::io::BufRead;
fn main() {
    let dir = std::path::PathBuf::from(std::env::args().nth(1).expect("a folder"));
    let (mut found, mut all) = (0, 0);
    for line in std::io::stdin().lock().lines().map_while(Result::ok) {
        let f: Vec<&str> = line.split('\t').collect();
        let [id, artist, title, sec] = f[..] else { continue };
        all += 1;
        match selecta_core::art::look_up(artist, title, sec.parse().unwrap_or(0.0)) {
            Ok(Some(jpeg)) => {
                found += 1;
                std::fs::write(dir.join(format!("{id}.jpg")), jpeg).expect("write");
            }
            Ok(None) => println!("none: {artist} - {title}"),
            Err(e) => {
                println!("error ({e}): {artist} - {title}");
                std::thread::sleep(std::time::Duration::from_secs(20));
            }
        }
    }
    println!("{found} of {all}");
}
