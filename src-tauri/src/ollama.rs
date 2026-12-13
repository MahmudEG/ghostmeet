use serde::{Deserialize, Serialize};
use std::time::Duration;

const OLLAMA_BASE_URL: &str = "http://127.0.0.1:11434";

#[derive(Serialize)]
struct GenerateRequest {
    model: String,
    prompt: String,
    stream: bool,
}

#[derive(Deserialize)]
struct GenerateResponse {
    response: String,
}

#[derive(Deserialize)]
struct TagsResponse {
    models: Vec<OllamaModelInfo>,
}

#[derive(Deserialize)]
struct OllamaModelInfo {
    name: String,
}

pub async fn list_models() -> Result<Vec<String>, String> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(3))
        .build()
        .map_err(|e| e.to_string())?;

    let resp = client
        .get(format!("{}/api/tags", OLLAMA_BASE_URL))
        .send()
        .await
        .map_err(|e| format!("Ollama unavailable at {}: {}", OLLAMA_BASE_URL, e))?;

    if !resp.status().is_success() {
        return Err(format!("Ollama returned HTTP {}", resp.status()));
    }

    let parsed: TagsResponse = resp
        .json()
        .await
        .map_err(|e| format!("Failed to parse Ollama model list: {}", e))?;

    Ok(parsed.models.into_iter().map(|m| m.name).collect())
}

pub async fn summarize_transcript(model: String, transcript: String) -> Result<String, String> {
    let clean_transcript = transcript.trim();
    if clean_transcript.is_empty() {
        return Err("Transcript is empty. Speak or add notes before summarizing.".into());
    }

    let chosen_model = if model.trim().is_empty() {
        "llama3.2".to_string()
    } else {
        model.trim().to_string()
    };

    let prompt = format!(
        "You are an on-device privacy-preserving meeting assistant. Summarize the following ephemeral call transcript concisely in Markdown with these exact sections:\n\
         ## Summary\n\
         (2-3 concise bullet points)\n\n\
         ## Key Decisions\n\
         (bulleted list, or '- None recorded')\n\n\
         ## Action Items\n\
         (bulleted checklist with '- [ ] ...')\n\n\
         Transcript:\n{}\n",
        clean_transcript
    );

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(60))
        .build()
        .map_err(|e| e.to_string())?;

    let resp = client
        .post(format!("{}/api/generate", OLLAMA_BASE_URL))
        .json(&GenerateRequest {
            model: chosen_model.clone(),
            prompt,
            stream: false,
        })
        .send()
        .await
        .map_err(|e| {
            format!(
                "Could not connect to local Ollama at {} ({}). Start Ollama and ensure '{}' is pulled.",
                OLLAMA_BASE_URL, e, chosen_model
            )
        })?;

    if !resp.status().is_success() {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        return Err(format!("Ollama error ({}): {}", status, body));
    }

    let data: GenerateResponse = resp
        .json()
        .await
        .map_err(|e| format!("Invalid response from Ollama: {}", e))?;

    Ok(data.response.trim().to_string())
}
