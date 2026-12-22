use serde::Deserialize;
use std::{path::Path, time::Duration};
use tauri::{Url, http::HeaderValue};
use tokio::process::Command;

const FAILURE: &str = "The local updater failed, so check your GitHub CLI sign-in and API quota.";
const MISMATCH: &str =
    "The downloaded update does not match the expected release asset, so Augur did not install it.";
const REPO: &str = "repos/neostryder/augur";

pub fn required(config: &Path) -> Result<bool, String> {
    config
        .join("github-auth-required")
        .try_exists()
        .map_err(|_| FAILURE.to_owned())
}

async fn gh(args: &[&str]) -> Result<Vec<u8>, String> {
    let mut command = Command::new("gh");
    #[cfg(windows)]
    command.creation_flags(0x08000000);
    command
        .args(args)
        .env("GH_PROMPT_DISABLED", "1")
        .kill_on_drop(true);
    let output = tokio::time::timeout(Duration::from_secs(30), command.output())
        .await
        .map_err(|_| FAILURE)?
        .map_err(|_| FAILURE)?;
    if !output.status.success() || output.stdout.is_empty() {
        return Err(FAILURE.into());
    }
    Ok(output.stdout)
}

#[derive(Deserialize)]
struct Asset {
    id: u64,
    name: String,
    browser_download_url: String,
}

impl Asset {
    fn endpoint(&self) -> Result<Url, String> {
        Url::parse(&format!(
            "https://api.github.com/{REPO}/releases/assets/{}",
            self.id
        ))
        .map_err(|_| MISMATCH.to_owned())
    }
}

async fn assets(release: &str) -> Result<Vec<Asset>, String> {
    let path = format!("{REPO}/releases/{release}");
    let bytes = gh(&["api", "--hostname", "github.com", &path, "--jq", ".assets"]).await?;
    serde_json::from_slice(&bytes).map_err(|_| MISMATCH.to_owned())
}

pub async fn manifest(channel: &str) -> Result<(Url, HeaderValue), String> {
    let release = match channel {
        "early" => "tags/edge-channel",
        "stable" => "latest",
        _ => return Err(MISMATCH.into()),
    };
    let url = assets(release)
        .await?
        .iter()
        .find(|a| a.name == "latest.json")
        .ok_or(MISMATCH)?
        .endpoint()?;
    let token = gh(&["auth", "token", "--hostname", "github.com"]).await?;
    let token = std::str::from_utf8(&token).map_err(|_| FAILURE)?.trim();
    if token.is_empty() {
        return Err(FAILURE.into());
    }
    let mut bearer = HeaderValue::from_str(&format!("Bearer {token}")).map_err(|_| FAILURE)?;
    bearer.set_sensitive(true);
    Ok((url, bearer))
}

fn resolve(assets: &[Asset], requested: &Url) -> Result<Url, String> {
    for asset in assets {
        let endpoint = asset.endpoint()?;
        if requested == &endpoint || requested.as_str() == asset.browser_download_url {
            return Ok(endpoint);
        }
    }
    Err(MISMATCH.into())
}

pub async fn installer(version: &str, requested: &Url) -> Result<Url, String> {
    if version.is_empty()
        || !version
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b".-+".contains(&c))
    {
        return Err(MISMATCH.into());
    }
    resolve(&assets(&format!("tags/v{version}")).await?, requested)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_download_assets_from_the_versioned_release() {
        let public = "https://github.com/neostryder/augur/releases/download/v1.2.3/app.exe";
        let assets = [Asset {
            id: 42,
            name: "app.exe".into(),
            browser_download_url: public.into(),
        }];
        let api =
            Url::parse("https://api.github.com/repos/neostryder/augur/releases/assets/42").unwrap();
        assert_eq!(resolve(&assets, &public.parse().unwrap()).unwrap(), api);
        assert_eq!(resolve(&assets, &api).unwrap(), api);
        for url in [
            "https://example.org/app.exe",
            "https://api.github.com/repos/neostryder/augur/releases/assets/43",
            "https://api.github.com/repos/neostryder/augur/releases/assets/42?next=other",
        ] {
            assert!(resolve(&assets, &url.parse().unwrap()).is_err());
        }
    }
}
