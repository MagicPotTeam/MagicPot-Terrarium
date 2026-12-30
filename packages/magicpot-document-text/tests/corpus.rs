//! The sample corpus (`corpus/`, read-only, built from the legacy child):
//! every stored request frame goes through the real program and the answer must be the stored
//! frame byte for byte; frames the legacy child refuses must end with exit code 2 and no
//! output. All mismatches are reported with their expected and actual category.

use std::time::Duration;

use magicpot_document_text::json::{self, Value};

mod common;

use common::field;

#[test]
fn every_corpus_case_answers_with_the_stored_frame() {
    let root = concat!(env!("CARGO_MANIFEST_DIR"), "/corpus");
    let manifest = std::fs::read_to_string(format!("{root}/manifest.json")).expect("manifest");
    let manifest = json::parse(&manifest).expect("valid JSON");
    let cases = field(&manifest, "cases")
        .and_then(Value::as_array)
        .expect("cases");
    let binary = env!("CARGO_BIN_EXE_magicpot-document-text");
    let mut mismatches = Vec::new();
    let mut tally: Vec<(String, usize)> = Vec::new();
    for case in cases {
        let id = field(case, "id")
            .and_then(Value::as_str)
            .unwrap_or("?")
            .to_string();
        let expect = field(case, "expect")
            .and_then(Value::as_str)
            .unwrap_or("?")
            .to_string();
        let request =
            std::fs::read(format!("{root}/cases/{id}.request.frame")).expect("request frame");
        let (status, stdout) =
            common::corpus_process::run(binary, &request, Duration::from_secs(20));
        let actual_category = match status {
            2 => "exit-2".to_string(),
            0 => match json::parse(&stdout) {
                Ok(value) => category(&value),
                Err(_) => "unparseable".to_string(),
            },
            other => format!("exit-{other}"),
        };
        let expected_category = match expect.as_str() {
            "exit-2" => "exit-2".to_string(),
            _ => format!(
                "answer {}",
                field(case, "code").and_then(Value::as_str).unwrap_or("ok")
            ),
        };
        let key = format!("expected {expected_category}, got {actual_category}");
        match tally.iter_mut().find(|(k, _)| *k == key) {
            Some((_, count)) => *count += 1,
            None => tally.push((key, 1)),
        }
        let problem = match expect.as_str() {
            "exit-2" if status == 2 && stdout.is_empty() => None,
            "exit-2" => Some(format!(
                "expected exit 2 with no output, got exit {status} and {} bytes",
                stdout.len()
            )),
            "answer" => {
                let expected = std::fs::read(format!("{root}/cases/{id}.response.frame"))
                    .map(|bytes| String::from_utf8(bytes).expect("UTF-8 frame"))
                    .ok();
                match expected {
                    Some(expected) => {
                        let answered = expected.clone() + "\n";
                        if status == 0 && stdout == answered {
                            None
                        } else {
                            Some(format!(
                                "expected exit 0 and the stored frame ({} bytes), got exit {status} and {} bytes\n--- expected ---\n{}\n--- actual ---\n{}",
                                answered.len(),
                                stdout.len(),
                                expected.chars().take(240).collect::<String>(),
                                stdout.chars().take(240).collect::<String>()
                            ))
                        }
                    }
                    None => Some("the response frame file is missing".to_string()),
                }
            }
            other => Some(format!("unknown expectation {other}")),
        };
        if let Some(problem) = problem {
            mismatches.push(format!("{id}: {problem}"));
        }
    }
    let mut summary: Vec<String> = tally
        .into_iter()
        .map(|(key, count)| format!("{key}: {count}"))
        .collect();
    summary.sort();
    eprintln!("{}", summary.join("\n"));
    if !mismatches.is_empty() {
        panic!(
            "{} of {} corpus cases differ:\n\n{}",
            mismatches.len(),
            cases.len(),
            mismatches.join("\n\n")
        );
    }
}

fn category(frame: &Value) -> String {
    match field(frame, "ok").and_then(Value::as_bool) {
        Some(false) => format!(
            "answer {}",
            field(frame, "code").and_then(Value::as_str).unwrap_or("?")
        ),
        _ => "answer ok".to_string(),
    }
}
