//! Is there a newer Selecta? Optional, off until the user turns it on (or
//! presses "Check now"): one request to GitHub's public releases API, which
//! sends nothing but the request itself. Drafts aren't returned by that API,
//! so a release is offered only once it has been tested and published.

use std::time::Duration;

use serde::Serialize;
use ts_rs::TS;

/// Where releases are published.
pub const REPO: &str = "Dhruvch1244/Selecta";

#[derive(Serialize, TS, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct UpdateInfo {
    pub current: String,
    pub latest: String,
    /// The release page, where the installers are.
    pub url: String,
    pub newer: bool,
    /// The release's notes, as published.
    pub notes: String,
}

/// `0.2.10` > `0.2.9`; a leading `v` and anything after `-` or `+` are ignored.
pub fn is_newer(latest: &str, current: &str) -> bool {
    let parts = |v: &str| -> Vec<u64> {
        v.trim().trim_start_matches('v').split(['-', '+']).next().unwrap_or("").split('.').map(|p| p.parse().unwrap_or(0)).collect()
    };
    let (a, b) = (parts(latest), parts(current));
    for i in 0..a.len().max(b.len()) {
        let (x, y) = (a.get(i).copied().unwrap_or(0), b.get(i).copied().unwrap_or(0));
        if x != y {
            return x > y;
        }
    }
    false
}

/// The latest published release against `current`.
pub fn check(current: &str) -> Result<UpdateInfo, String> {
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .timeout_global(Some(Duration::from_secs(10)))
        .http_status_as_error(false)
        .user_agent("Selecta (DJ app)")
        .build()
        .into();
    let mut res = agent
        .get(format!("https://api.github.com/repos/{REPO}/releases/latest"))
        .header("accept", "application/vnd.github+json")
        .call()
        .map_err(|e| e.to_string())?;
    match res.status().as_u16() {
        200 => {}
        404 => return Err("no release has been published yet".into()),
        s => return Err(format!("GitHub answered {s}")),
    }
    let v: serde_json::Value =
        serde_json::from_str(&res.body_mut().read_to_string().map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    let latest = v["tag_name"].as_str().unwrap_or("").trim_start_matches('v').to_string();
    let url = v["html_url"].as_str().map(String::from).unwrap_or_else(|| format!("https://github.com/{REPO}/releases/latest"));
    let notes = v["body"].as_str().unwrap_or("").chars().take(2000).collect();
    Ok(UpdateInfo { newer: is_newer(&latest, current), current: current.into(), latest, url, notes })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn versions_compare_by_number_not_text() {
        assert!(is_newer("0.2.10", "0.2.9"));
        assert!(is_newer("v0.3.0", "0.2.9"));
        assert!(is_newer("1.0", "0.9.9"));
        assert!(!is_newer("0.2.0", "0.2.0"));
        assert!(!is_newer("0.2.0-beta.1", "0.2.0"));
        assert!(!is_newer("0.1.9", "0.2.0"));
        assert!(!is_newer("", "0.2.0"));
    }
}
