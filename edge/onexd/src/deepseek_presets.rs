use anyhow::{ensure, Context, Result};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;

const DARWIN_RC5: &str = "a257ded3fbcb9211d5ea0329cec68a07bbd05a5caaa73fd46693c02aa02c52e9";
// Exact entries from dsh/node_modules/@deepseek-ai/dsh-web-app/presets in this signed app.asar.
// A new vendor archive must be qualified independently, including its default plugin policy.
const PRESETS: [(&str, u64, usize, &str); 3] = [
    ("standard", 123973570, 7286, "e40bb192ed3b835312c2acd2ccd64d3bc4b85f80a7bc95b132cb18fbee190b5d"),
    ("ptc", 123966471, 7099, "838665e063dc8bcab4caf24e41ec848373c434df4262feb981306944e1cec7fd"),
    ("cordis", 123955267, 7480, "6be896c3d4885f395bf1856753f454cf725709ffdddcc57f1e6b8d8c07181f34"),
];

pub(crate) fn render(entries: &[Value], entry: &Path, release_sha256: &str) -> Result<Vec<u8>> {
    if release_sha256 != DARWIN_RC5 {
        return Ok(serde_json::to_vec_pretty(entries)?);
    }
    let contents = entry.parent().and_then(Path::parent).context("missing DeepSeek bundle Contents directory")?;
    let mut archive = File::open(contents.join("Resources/app.asar"))?;
    let mut output = entries.iter().map(|entry| format!("- {entry}\n")).collect::<String>();
    for (name, offset, len, digest) in PRESETS {
        archive.seek(SeekFrom::Start(offset))?;
        let mut buffer = vec![0; len];
        archive.read_exact(&mut buffer)?;
        ensure!(format!("{:x}", Sha256::digest(&buffer)) == digest, "DeepSeek preset {name} checksum mismatch");
        append_preset(&mut output, name, std::str::from_utf8(&buffer)?)?;
    }
    Ok(output.into_bytes())
}

fn append_preset(output: &mut String, name: &str, source: &str) -> Result<()> {
    // Cordis replaces the whole preset config by id. Preserve its id, order, persona, tools and conditions.
    const MANAGER: &str = "          - id: tool-plugin-manager\n            name: '@deepseek-ai/dsh-plugin-manager/tools'\n            disabled: ";
    let (_, config) = source.split_once("\n      config:\n").context("missing DeepSeek preset config")?;
    let disable = format!("{MANAGER}true\n");
    // PTC already disables the tool. Standard and Cordis conditionally enable it for interactive profiles.
    let original = if name == "ptc" { disable.clone() } else { format!("{MANAGER}!!js \"!ctx.get('profileContext')\"\n") };
    ensure!(config.matches(&original).count() == 1, "unexpected DeepSeek preset {name} plugin policy");
    output.push_str(&format!("- id: preset-{name}\n  config:\n"));
    for line in config.replace(&original, &disable).lines() {
        output.push_str(line.strip_prefix("    ").unwrap_or(line));
        output.push('\n');
    }
    Ok(())
}

#[cfg(test)]
pub(crate) fn read_test_entries(path: &Path) -> Result<Vec<Value>> {
    let content = std::fs::read_to_string(path)?;
    if content.starts_with('[') {
        return Ok(serde_json::from_str(&content)?);
    }
    // Native qualification adds one QA input plugin, then re-renders the intact signed preset config.
    content.lines()
        .take_while(|line| line.starts_with("- {"))
        .map(|line| Ok(serde_json::from_str(&line[2..])?))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn previous_releases_keep_their_existing_profile() {
        let entries = vec![json!({"id":"plugin-manager","disabled":true})];
        assert_eq!(
            render(&entries, Path::new("unused"), "legacy").unwrap(),
            serde_json::to_vec_pretty(&entries).unwrap()
        );
    }

    #[test]
    fn changed_preset_bytes_are_rejected() {
        let temp = tempfile::tempdir().unwrap();
        let resources = temp.path().join("Contents/Resources");
        std::fs::create_dir_all(&resources).unwrap();
        File::create(resources.join("app.asar")).unwrap().set_len(PRESETS[0].1 + PRESETS[0].2 as u64).unwrap();
        let err = render(&[], &temp.path().join("Contents/MacOS/DeepSeek Harness"), DARWIN_RC5).unwrap_err();
        assert!(err.to_string().contains("standard checksum mismatch"));
    }
}
