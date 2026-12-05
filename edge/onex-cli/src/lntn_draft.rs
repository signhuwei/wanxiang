use std::io::Read;

use anyhow::{Context, Result, bail, ensure};
use onex_core::ipc::{LntnDraftCommand as Command, Request};

pub async fn run(args: &[String]) -> Result<()> {
    let args: Vec<_> = args.iter().map(String::as_str).collect();
    let status = super::call(&Request::Status).await?;
    let device_id = status["device_id"].as_str().context("请先登录当前 Edge")?.to_owned();
    let operation = parse(&args, std::io::stdin().lock())?;
    super::print_reply(super::call(&Request::LntnDraft { device_id, operation }).await?)
}

fn parse(args: &[&str], input: impl Read) -> Result<Command> {
    let read_body = || -> Result<Vec<u8>> {
        let mut body = Vec::new();
        input.take(32769).read_to_end(&mut body)?;
        ensure!(body.len() <= 32768, "草稿 JSON 超过 32 KiB");
        Ok(body)
    };
    let revision = |s: &str| -> Result<u64> {
        let n: u64 = s.parse().context("revision 必须是正整数")?;
        ensure!(n > 0, "revision 必须是正整数");
        Ok(n)
    };
    Ok(match args {
        ["list", options @ ..] => {
            let (mut cave_id, mut cursor) = (None, None);
            for pair in options.chunks(2) {
                match pair {
                    ["--cave", value] if cave_id.is_none() => cave_id = Some((*value).into()),
                    ["--cursor", value] if cursor.is_none() => cursor = Some((*value).into()),
                    _ => bail!("{}", super::USAGE),
                }
            }
            Command::List { cursor, cave_id }
        }
        ["show", id] => Command::Show { id: (*id).into() },
        ["create", key] => Command::Create {
            key: (*key).into(),
            fields: serde_json::from_slice(&read_body()?).context("草稿需要 assignee_id 和 title")?,
        },
        ["edit", id, rev] => Command::Edit {
            id: (*id).into(),
            revision: revision(rev)?,
            changes: serde_json::from_slice(&read_body()?).context("请输入要修改字段的 JSON 对象")?,
        },
        ["submit", id, rev] => Command::Submit { id: (*id).into(), revision: revision(rev)? },
        _ => bail!("{}", super::USAGE),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_only_supported_draft_operations_and_fields() {
        let body = br#"{"assignee_id":"usr_a","title":"handoff","inspect_session_id":"ses_a"}"#;
        let Command::Create { key, fields } = parse(&["create", "retry-1"], body.as_slice()).unwrap() else { panic!() };
        assert_eq!(key, "retry-1");
        assert_eq!(fields.inspect_session_id.as_deref(), Some("ses_a"));
        assert!(parse(&["edit", "draft_a", "0"], body.as_slice()).is_err());
        assert!(parse(&["list", "--cursor"], &[][..]).is_err());
        assert!(parse(&["create", "k"], br#"{"assignee_id":"x","title":"t","submit":true}"#.as_slice()).is_err());
        assert!(parse(&["create", "k"], vec![b' '; 32769].as_slice()).is_err());
    }
}
