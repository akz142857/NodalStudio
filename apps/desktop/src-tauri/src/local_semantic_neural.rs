//! Pure Rust (zero C/C++, zero `unsafe`) BERT `WordPiece` tokenizer, Candle neural
//! encoder (`BAAI/bge-small-zh-v1.5` compatible), and lazy idle-unloading wrapper.
//!
//! Security & resource invariants:
//! - Strictly `#![forbid(unsafe_code)]` compatible: weights are loaded via
//!   `candle_nn::VarBuilder::from_buffered_safetensors`, avoiding mmap FFI/unsafe
//!   and guaranteeing deterministic RAM reclamation on `unload()`.
//! - Header-only `validate_neural_pack_dir` verifies `config.json`, `vocab.txt`,
//!   and `model.safetensors` layout & shapes before atomic activation without
//!   allocating the full model weights into memory.
//! - Idle eviction (`unload_if_idle`) drops all tensors back to 0 MB after
//!   inactivity (default 5 minutes).

use std::{
    collections::HashMap,
    fs::File,
    io::Read,
    path::{Path, PathBuf},
    sync::Mutex,
    time::{Duration, Instant},
};

use candle_core::{D, DType, Device, Module, Tensor};
use candle_nn::{Embedding, Linear, VarBuilder, embedding, linear};
use serde::Deserialize;
use unicode_normalization::UnicodeNormalization;

pub(crate) const NEURAL_CONFIG_FILENAME: &str = "config.json";
pub(crate) const NEURAL_VOCAB_FILENAME: &str = "vocab.txt";
pub(crate) const NEURAL_WEIGHTS_FILENAME: &str = "model.safetensors";

pub(crate) const QUERY_MAX_TOKENS: usize = 64;
pub(crate) const DOC_MAX_TOKENS: usize = 128;
pub(crate) const DEFAULT_IDLE_UNLOAD_DURATION: Duration = Duration::from_mins(5);

pub(crate) const MAX_NEURAL_WEIGHTS_BYTES: u64 = 128 * 1024 * 1024;
const MAX_NEURAL_CONFIG_BYTES: u64 = 1024 * 1024;
const MAX_NEURAL_VOCAB_BYTES: u64 = 16 * 1024 * 1024;
const MAX_SAFETENSORS_HEADER_BYTES: usize = 16 * 1024 * 1024;
const MAX_WORDPIECE_WORD_CHARS: usize = 100;

const fn default_layer_norm_eps() -> f64 {
    1e-12
}

const fn default_max_position_embeddings() -> usize {
    512
}

const fn default_type_vocab_size() -> usize {
    2
}

/// Standard `HuggingFace` BERT `config.json` parameters.
#[derive(Debug, Clone, Deserialize)]
pub(crate) struct BertConfig {
    pub(crate) vocab_size: usize,
    pub(crate) hidden_size: usize,
    pub(crate) num_hidden_layers: usize,
    pub(crate) num_attention_heads: usize,
    pub(crate) intermediate_size: usize,
    #[serde(default = "default_layer_norm_eps")]
    pub(crate) layer_norm_eps: f64,
    #[serde(default = "default_max_position_embeddings")]
    pub(crate) max_position_embeddings: usize,
    #[serde(default = "default_type_vocab_size")]
    pub(crate) type_vocab_size: usize,
}

impl BertConfig {
    fn validate(&self) -> Result<(), String> {
        if self.vocab_size == 0 || self.vocab_size > 500_000 {
            return Err("Invalid BERT vocab_size in config.json.".to_owned());
        }
        if self.hidden_size == 0 || self.hidden_size > 4_096 {
            return Err("Invalid BERT hidden_size in config.json.".to_owned());
        }
        if self.num_hidden_layers == 0 || self.num_hidden_layers > 48 {
            return Err("Invalid BERT num_hidden_layers in config.json.".to_owned());
        }
        if self.num_attention_heads == 0
            || self.num_attention_heads > 64
            || !self.hidden_size.is_multiple_of(self.num_attention_heads)
        {
            return Err("Invalid BERT num_attention_heads in config.json.".to_owned());
        }
        if self.intermediate_size == 0 || self.intermediate_size > 16_384 {
            return Err("Invalid BERT intermediate_size in config.json.".to_owned());
        }
        if self.max_position_embeddings < 2 || self.max_position_embeddings > 4_096 {
            return Err("Invalid BERT max_position_embeddings in config.json.".to_owned());
        }
        if self.type_vocab_size == 0 || self.type_vocab_size > 16 {
            return Err("Invalid BERT type_vocab_size in config.json.".to_owned());
        }
        if !self.layer_norm_eps.is_finite() || self.layer_norm_eps <= 0.0 {
            return Err("Invalid BERT layer_norm_eps in config.json.".to_owned());
        }
        Ok(())
    }
}

/// Pure Rust BERT `WordPiece` tokenizer supporting Chinese CJK & English mixed text.
#[derive(Debug, Clone)]
pub(crate) struct WordPieceTokenizer {
    vocab: HashMap<String, u32>,
    #[allow(dead_code)]
    pad_id: u32,
    unk_id: u32,
    cls_id: u32,
    sep_id: u32,
}

impl WordPieceTokenizer {
    pub(crate) fn from_file(path: &Path) -> Result<Self, String> {
        let meta = std::fs::metadata(path)
            .map_err(|_| "Unable to read neural tokenizer vocab.txt metadata.".to_owned())?;
        if !meta.is_file() || meta.len() == 0 || meta.len() > MAX_NEURAL_VOCAB_BYTES {
            return Err("Invalid neural tokenizer vocab.txt size.".to_owned());
        }
        let raw = std::fs::read_to_string(path)
            .map_err(|_| "Unable to read neural tokenizer vocab.txt.".to_owned())?;
        Self::from_vocab_str(&raw)
    }

    pub(crate) fn from_vocab_str(raw: &str) -> Result<Self, String> {
        let mut vocab = HashMap::new();
        for (idx, line) in raw.lines().enumerate() {
            let id = u32::try_from(idx)
                .map_err(|_| "Tokenizer vocab.txt exceeds u32 token index limit.".to_owned())?;
            vocab.entry(line.to_owned()).or_insert(id);
        }
        if vocab.is_empty() {
            return Err("Tokenizer vocab.txt is empty.".to_owned());
        }
        let pad_id = *vocab
            .get("[PAD]")
            .ok_or_else(|| "Tokenizer vocab.txt is missing [PAD] token.".to_owned())?;
        let unk_id = *vocab
            .get("[UNK]")
            .ok_or_else(|| "Tokenizer vocab.txt is missing [UNK] token.".to_owned())?;
        let cls_id = *vocab
            .get("[CLS]")
            .ok_or_else(|| "Tokenizer vocab.txt is missing [CLS] token.".to_owned())?;
        let sep_id = *vocab
            .get("[SEP]")
            .ok_or_else(|| "Tokenizer vocab.txt is missing [SEP] token.".to_owned())?;

        Ok(Self {
            vocab,
            pad_id,
            unk_id,
            cls_id,
            sep_id,
        })
    }

    pub(crate) fn vocab_len(&self) -> usize {
        self.vocab.len()
    }

    /// Tokenizes `text` into `[CLS] ... [SEP]` token IDs truncated to `max_tokens`.
    pub(crate) fn encode(&self, text: &str, max_tokens: usize) -> Vec<u32> {
        let effective_max = max_tokens.max(2);
        let max_body = effective_max - 2;
        let mut ids = Vec::with_capacity(effective_max.min(64));
        ids.push(self.cls_id);

        let cleaned = basic_preprocess(text);
        let mut word_buf = String::new();
        for token in cleaned.split_whitespace() {
            if ids.len() > max_body {
                break;
            }
            self.wordpiece_into(token, max_body, &mut word_buf, &mut ids);
        }

        ids.push(self.sep_id);
        ids
    }

    fn wordpiece_into(
        &self,
        token: &str,
        max_body: usize,
        candidate_buf: &mut String,
        out: &mut Vec<u32>,
    ) {
        if token.is_empty() {
            return;
        }
        if token.chars().count() > MAX_WORDPIECE_WORD_CHARS {
            if out.len() - 1 < max_body {
                out.push(self.unk_id);
            }
            return;
        }

        let mut char_bounds: Vec<usize> = token.char_indices().map(|(i, _)| i).collect();
        char_bounds.push(token.len());

        let mut sub_tokens: Vec<u32> = Vec::new();
        let mut start_idx = 0_usize;
        let mut is_bad = false;

        while start_idx + 1 < char_bounds.len() {
            let start_byte = char_bounds[start_idx];
            let mut end_idx = char_bounds.len() - 1;
            let mut found: Option<(u32, usize)> = None;

            while end_idx > start_idx {
                let end_byte = char_bounds[end_idx];
                let slice = &token[start_byte..end_byte];
                let matched_id = if start_idx == 0 {
                    self.vocab.get(slice).copied()
                } else {
                    candidate_buf.clear();
                    candidate_buf.push_str("##");
                    candidate_buf.push_str(slice);
                    self.vocab.get(candidate_buf.as_str()).copied()
                };
                if let Some(id) = matched_id {
                    found = Some((id, end_idx));
                    break;
                }
                end_idx -= 1;
            }

            if let Some((id, next_start)) = found {
                sub_tokens.push(id);
                start_idx = next_start;
            } else {
                is_bad = true;
                break;
            }
        }

        if is_bad {
            if out.len() - 1 < max_body {
                out.push(self.unk_id);
            }
        } else {
            let remaining = max_body.saturating_sub(out.len() - 1);
            out.extend(sub_tokens.into_iter().take(remaining));
        }
    }
}

fn is_bert_control(ch: char) -> bool {
    if ch == '\0' || ch == '\u{FFFD}' {
        return true;
    }
    if matches!(ch, '\t' | '\n' | '\r') {
        return false;
    }
    ch.is_control()
}

fn is_cjk_char(ch: char) -> bool {
    matches!(
        ch as u32,
        0x3400..=0x4DBF
            | 0x4E00..=0x9FFF
            | 0xF900..=0xFAFF
            | 0x20000..=0x2A6DF
            | 0x2A700..=0x2B73F
            | 0x2B740..=0x2B81F
            | 0x2B820..=0x2CEAF
            | 0x2F800..=0x2FA1F
    )
}

fn is_bert_punctuation(ch: char) -> bool {
    if ch.is_ascii_punctuation() {
        return true;
    }
    if ch.is_alphanumeric() || ch.is_whitespace() || is_cjk_char(ch) {
        return false;
    }
    matches!(
        ch as u32,
        0x00A1..=0x00BF
            | 0x2000..=0x206F
            | 0x3001..=0x303F
            | 0xFE10..=0xFE1F
            | 0xFE30..=0xFE6F
            | 0xFF01..=0xFF0F
            | 0xFF1A..=0xFF20
            | 0xFF3B..=0xFF40
            | 0xFF5B..=0xFF65
    ) || (!ch.is_alphanumeric() && !ch.is_whitespace() && !is_bert_control(ch))
}

/// BERT basic preprocessing: NFKC normalization, control stripping, whitespace
/// normalization, CJK character spacing, punctuation isolation, and lowercasing.
fn basic_preprocess(text: &str) -> String {
    let mut out = String::with_capacity(text.len() + 16);
    for ch in text.nfkc() {
        if is_bert_control(ch) {
            continue;
        }
        if ch.is_whitespace() {
            out.push(' ');
        } else if is_cjk_char(ch) || is_bert_punctuation(ch) {
            out.push(' ');
            out.push(ch);
            out.push(' ');
        } else {
            for lower in ch.to_lowercase() {
                out.push(lower);
            }
        }
    }
    out
}

/// Two-pass numerically stable `LayerNorm` over the last dimension.
/// Avoids catastrophic cancellation (`E[X^2] - E[X]^2 < 0` with BERT's `1e-12` eps)
/// in `candle-nn`'s single-pass CPU kernel.
struct BertLayerNorm {
    weight: Tensor,
    bias: Tensor,
    eps: f64,
}

impl BertLayerNorm {
    fn load(hidden_size: usize, eps: f64, vb: &VarBuilder<'_>) -> candle_core::Result<Self> {
        let weight_name = if vb.contains_tensor("weight") {
            "weight"
        } else {
            "gamma"
        };
        let bias_name = if vb.contains_tensor("bias") {
            "bias"
        } else {
            "beta"
        };
        let weight = vb.get(hidden_size, weight_name)?;
        let bias = vb.get(hidden_size, bias_name)?;
        Ok(Self { weight, bias, eps })
    }

    fn forward(&self, xs: &Tensor) -> candle_core::Result<Tensor> {
        let hidden_size = xs.dim(D::Minus1)?;
        #[allow(clippy::cast_precision_loss)]
        let denom = hidden_size as f64;
        let mean = (xs.sum_keepdim(D::Minus1)? / denom)?;
        let centered = xs.broadcast_sub(&mean)?;
        let var = (centered.sqr()?.sum_keepdim(D::Minus1)? / denom)?;
        let normed = centered.broadcast_div(&(var + self.eps)?.sqrt()?)?;
        normed
            .broadcast_mul(&self.weight)?
            .broadcast_add(&self.bias)
    }
}

struct BertEmbeddings {
    word_embeddings: Embedding,
    position_embeddings: Embedding,
    token_type_embeddings: Embedding,
    layer_norm: BertLayerNorm,
}

impl BertEmbeddings {
    fn load(vb: &VarBuilder<'_>, cfg: &BertConfig) -> candle_core::Result<Self> {
        let word_embeddings = embedding(cfg.vocab_size, cfg.hidden_size, vb.pp("word_embeddings"))?;
        let position_embeddings = embedding(
            cfg.max_position_embeddings,
            cfg.hidden_size,
            vb.pp("position_embeddings"),
        )?;
        let token_type_embeddings = embedding(
            cfg.type_vocab_size,
            cfg.hidden_size,
            vb.pp("token_type_embeddings"),
        )?;
        let layer_norm =
            BertLayerNorm::load(cfg.hidden_size, cfg.layer_norm_eps, &vb.pp("LayerNorm"))?;
        Ok(Self {
            word_embeddings,
            position_embeddings,
            token_type_embeddings,
            layer_norm,
        })
    }

    fn forward(
        &self,
        input_ids: &Tensor,
        position_ids: &Tensor,
        token_type_ids: &Tensor,
    ) -> candle_core::Result<Tensor> {
        let words = self.word_embeddings.forward(input_ids)?;
        let positions = self.position_embeddings.forward(position_ids)?;
        let token_types = self.token_type_embeddings.forward(token_type_ids)?;
        let summed = (words + positions)?.broadcast_add(&token_types)?;
        self.layer_norm.forward(&summed)
    }
}

struct BertSelfAttention {
    query: Linear,
    key: Linear,
    value: Linear,
    num_attention_heads: usize,
    attention_head_size: usize,
    scale: f64,
}

impl BertSelfAttention {
    fn load(vb: &VarBuilder<'_>, cfg: &BertConfig) -> candle_core::Result<Self> {
        let attention_head_size = cfg.hidden_size / cfg.num_attention_heads;
        let query = linear(cfg.hidden_size, cfg.hidden_size, vb.pp("query"))?;
        let key = linear(cfg.hidden_size, cfg.hidden_size, vb.pp("key"))?;
        let value = linear(cfg.hidden_size, cfg.hidden_size, vb.pp("value"))?;
        #[allow(clippy::cast_precision_loss)]
        let scale = 1.0 / (attention_head_size as f64).sqrt();
        Ok(Self {
            query,
            key,
            value,
            num_attention_heads: cfg.num_attention_heads,
            attention_head_size,
            scale,
        })
    }

    fn transpose_for_scores(&self, xs: &Tensor) -> candle_core::Result<Tensor> {
        let (batch, seq_len, _) = xs.dims3()?;
        xs.reshape((
            batch,
            seq_len,
            self.num_attention_heads,
            self.attention_head_size,
        ))?
        .transpose(1, 2)?
        .contiguous()
    }

    fn forward(&self, hidden_states: &Tensor) -> candle_core::Result<Tensor> {
        let (batch, seq_len, hidden_size) = hidden_states.dims3()?;
        let q = self.transpose_for_scores(&self.query.forward(hidden_states)?)?;
        let k = self.transpose_for_scores(&self.key.forward(hidden_states)?)?;
        let v = self.transpose_for_scores(&self.value.forward(hidden_states)?)?;

        let attn_scores = (q.matmul(&k.t()?.contiguous()?)? * self.scale)?;
        let attn_probs = candle_nn::ops::softmax_last_dim(&attn_scores)?;
        let context = attn_probs.matmul(&v)?;
        context
            .transpose(1, 2)?
            .contiguous()?
            .reshape((batch, seq_len, hidden_size))
    }
}

struct BertSelfOutput {
    dense: Linear,
    layer_norm: BertLayerNorm,
}

impl BertSelfOutput {
    fn load(vb: &VarBuilder<'_>, cfg: &BertConfig) -> candle_core::Result<Self> {
        let dense = linear(cfg.hidden_size, cfg.hidden_size, vb.pp("dense"))?;
        let layer_norm =
            BertLayerNorm::load(cfg.hidden_size, cfg.layer_norm_eps, &vb.pp("LayerNorm"))?;
        Ok(Self { dense, layer_norm })
    }

    fn forward(&self, hidden_states: &Tensor, residual: &Tensor) -> candle_core::Result<Tensor> {
        let projected = self.dense.forward(hidden_states)?;
        self.layer_norm.forward(&(projected + residual)?)
    }
}

struct BertAttention {
    self_attn: BertSelfAttention,
    output: BertSelfOutput,
}

impl BertAttention {
    fn load(vb: &VarBuilder<'_>, cfg: &BertConfig) -> candle_core::Result<Self> {
        let self_attn = BertSelfAttention::load(&vb.pp("self"), cfg)?;
        let output = BertSelfOutput::load(&vb.pp("output"), cfg)?;
        Ok(Self { self_attn, output })
    }

    fn forward(&self, hidden_states: &Tensor) -> candle_core::Result<Tensor> {
        let attn_out = self.self_attn.forward(hidden_states)?;
        self.output.forward(&attn_out, hidden_states)
    }
}

struct BertIntermediate {
    dense: Linear,
}

impl BertIntermediate {
    fn load(vb: &VarBuilder<'_>, cfg: &BertConfig) -> candle_core::Result<Self> {
        let dense = linear(cfg.hidden_size, cfg.intermediate_size, vb.pp("dense"))?;
        Ok(Self { dense })
    }

    fn forward(&self, hidden_states: &Tensor) -> candle_core::Result<Tensor> {
        self.dense.forward(hidden_states)?.gelu_erf()
    }
}

struct BertOutput {
    dense: Linear,
    layer_norm: BertLayerNorm,
}

impl BertOutput {
    fn load(vb: &VarBuilder<'_>, cfg: &BertConfig) -> candle_core::Result<Self> {
        let dense = linear(cfg.intermediate_size, cfg.hidden_size, vb.pp("dense"))?;
        let layer_norm =
            BertLayerNorm::load(cfg.hidden_size, cfg.layer_norm_eps, &vb.pp("LayerNorm"))?;
        Ok(Self { dense, layer_norm })
    }

    fn forward(&self, hidden_states: &Tensor, residual: &Tensor) -> candle_core::Result<Tensor> {
        let projected = self.dense.forward(hidden_states)?;
        self.layer_norm.forward(&(projected + residual)?)
    }
}

struct BertLayer {
    attention: BertAttention,
    intermediate: BertIntermediate,
    output: BertOutput,
}

impl BertLayer {
    fn load(vb: &VarBuilder<'_>, cfg: &BertConfig) -> candle_core::Result<Self> {
        let attention = BertAttention::load(&vb.pp("attention"), cfg)?;
        let intermediate = BertIntermediate::load(&vb.pp("intermediate"), cfg)?;
        let output = BertOutput::load(&vb.pp("output"), cfg)?;
        Ok(Self {
            attention,
            intermediate,
            output,
        })
    }

    fn forward(&self, hidden_states: &Tensor) -> candle_core::Result<Tensor> {
        let attn_out = self.attention.forward(hidden_states)?;
        let intermediate_out = self.intermediate.forward(&attn_out)?;
        self.output.forward(&intermediate_out, &attn_out)
    }
}

/// Pure Rust CPU BERT encoder compatible with `HuggingFace` `BAAI/bge-small-zh-v1.5`.
pub(crate) struct CandleBertModel {
    embeddings: BertEmbeddings,
    layers: Vec<BertLayer>,
    hidden_size: usize,
    max_position_embeddings: usize,
    device: Device,
}

impl CandleBertModel {
    pub(crate) fn load(config_path: &Path, weights_path: &Path) -> Result<Self, String> {
        let cfg = load_bert_config(config_path)?;
        let meta = std::fs::metadata(weights_path)
            .map_err(|_| "Unable to read neural weights metadata.".to_owned())?;
        if !meta.is_file() || meta.len() == 0 || meta.len() > MAX_NEURAL_WEIGHTS_BYTES {
            return Err("Invalid neural weights file size.".to_owned());
        }
        let weights_bytes = std::fs::read(weights_path)
            .map_err(|_| "Unable to read neural model.safetensors file.".to_owned())?;
        let device = Device::Cpu;
        let root_vb = VarBuilder::from_buffered_safetensors(weights_bytes, DType::F32, &device)
            .map_err(|err| format!("Unable to parse neural safetensors weights: {err}"))?;
        let vb = if root_vb.contains_tensor("embeddings.word_embeddings.weight") {
            root_vb
        } else if root_vb.contains_tensor("bert.embeddings.word_embeddings.weight") {
            root_vb.pp("bert")
        } else {
            return Err(
                "Neural safetensors file is missing embeddings.word_embeddings.weight.".to_owned(),
            );
        };

        let embeddings = BertEmbeddings::load(&vb.pp("embeddings"), &cfg)
            .map_err(|err| format!("Unable to load BERT embeddings: {err}"))?;
        let encoder_vb = vb.pp("encoder").pp("layer");
        let mut layers = Vec::with_capacity(cfg.num_hidden_layers);
        for layer_idx in 0..cfg.num_hidden_layers {
            let layer = BertLayer::load(&encoder_vb.pp(layer_idx), &cfg)
                .map_err(|err| format!("Unable to load BERT encoder layer {layer_idx}: {err}"))?;
            layers.push(layer);
        }

        Ok(Self {
            embeddings,
            layers,
            hidden_size: cfg.hidden_size,
            max_position_embeddings: cfg.max_position_embeddings,
            device,
        })
    }

    /// Runs a `(1, seq_len)` forward pass, extracts the `[CLS]` vector at position 0,
    /// and returns an L2-normalized `Vec<f32>`.
    pub(crate) fn encode_token_ids(&self, token_ids: &[u32]) -> Result<Vec<f32>, String> {
        if token_ids.is_empty() {
            return Err("Token sequence must not be empty.".to_owned());
        }
        let seq_len = token_ids.len().min(self.max_position_embeddings);
        let seq_len_u32 = u32::try_from(seq_len)
            .map_err(|_| "Token sequence length exceeds u32 range.".to_owned())?;

        let input_ids = Tensor::from_slice(&token_ids[..seq_len], (1, seq_len), &self.device)
            .map_err(|err| format!("Unable to build input_ids tensor: {err}"))?;
        let position_ids = Tensor::arange(0_u32, seq_len_u32, &self.device)
            .and_then(|t| t.unsqueeze(0))
            .map_err(|err| format!("Unable to build position_ids tensor: {err}"))?;
        let token_type_ids = Tensor::zeros((1, seq_len), DType::U32, &self.device)
            .map_err(|err| format!("Unable to build token_type_ids tensor: {err}"))?;

        let mut hidden = self
            .embeddings
            .forward(&input_ids, &position_ids, &token_type_ids)
            .map_err(|err| format!("BERT embedding forward failed: {err}"))?;

        for layer in &self.layers {
            hidden = layer
                .forward(&hidden)
                .map_err(|err| format!("BERT encoder forward failed: {err}"))?;
        }

        let cls = hidden
            .get(0)
            .and_then(|batch0| batch0.get(0))
            .map_err(|err| format!("Unable to extract [CLS] embedding: {err}"))?;
        let mut vec = cls
            .to_vec1::<f32>()
            .map_err(|err| format!("Unable to materialize [CLS] vector: {err}"))?;
        if vec.len() != self.hidden_size {
            return Err("Unexpected [CLS] embedding dimensionality.".to_owned());
        }
        if vec.iter().any(|v| !v.is_finite()) {
            return Err("Neural embedder produced non-finite values.".to_owned());
        }
        l2_normalize(&mut vec);
        Ok(vec)
    }
}

fn l2_normalize(vec: &mut [f32]) {
    let norm_sq: f32 = vec.iter().map(|v| v * v).sum();
    if norm_sq > f32::EPSILON {
        let inv = norm_sq.sqrt().recip();
        for value in vec {
            *value *= inv;
        }
    }
}

fn load_bert_config(path: &Path) -> Result<BertConfig, String> {
    let meta = std::fs::metadata(path)
        .map_err(|_| "Unable to read neural config.json metadata.".to_owned())?;
    if !meta.is_file() || meta.len() == 0 || meta.len() > MAX_NEURAL_CONFIG_BYTES {
        return Err("Invalid neural config.json size.".to_owned());
    }
    let raw = std::fs::read_to_string(path)
        .map_err(|_| "Unable to read neural config.json.".to_owned())?;
    let cfg: BertConfig =
        serde_json::from_str(&raw).map_err(|_| "Invalid BERT config.json JSON.".to_owned())?;
    cfg.validate()?;
    Ok(cfg)
}

#[derive(Deserialize)]
struct SafetensorHeaderEntry {
    dtype: String,
    shape: Vec<usize>,
    data_offsets: [u64; 2],
}

fn parse_safetensors_header(
    weights_path: &Path,
) -> Result<HashMap<String, SafetensorHeaderEntry>, String> {
    let meta = std::fs::metadata(weights_path)
        .map_err(|_| "Unable to read model.safetensors metadata.".to_owned())?;
    if !meta.is_file() || meta.len() <= 8 || meta.len() > MAX_NEURAL_WEIGHTS_BYTES {
        return Err("Invalid model.safetensors file size.".to_owned());
    }
    let file_len = meta.len();
    let mut file = File::open(weights_path)
        .map_err(|_| "Unable to open model.safetensors for validation.".to_owned())?;
    let mut len_buf = [0_u8; 8];
    file.read_exact(&mut len_buf)
        .map_err(|_| "Unable to read model.safetensors header length.".to_owned())?;
    let header_len_u64 = u64::from_le_bytes(len_buf);
    let header_len = usize::try_from(header_len_u64)
        .map_err(|_| "model.safetensors header length overflow.".to_owned())?;
    if header_len == 0 || header_len > MAX_SAFETENSORS_HEADER_BYTES {
        return Err("Invalid model.safetensors header length.".to_owned());
    }
    let data_start = 8_u64
        .checked_add(header_len_u64)
        .ok_or_else(|| "model.safetensors header offset overflow.".to_owned())?;
    if data_start >= file_len {
        return Err("model.safetensors header exceeds file length.".to_owned());
    }

    let mut header_bytes = vec![0_u8; header_len];
    file.read_exact(&mut header_bytes)
        .map_err(|_| "Unable to read model.safetensors header bytes.".to_owned())?;
    let header_json: HashMap<String, serde_json::Value> = serde_json::from_slice(&header_bytes)
        .map_err(|_| "Invalid model.safetensors JSON header.".to_owned())?;

    let payload_len = file_len - data_start;
    let mut tensors: HashMap<String, SafetensorHeaderEntry> = HashMap::new();
    let mut max_end = 0_u64;

    for (name, value) in header_json {
        if name == "__metadata__" {
            continue;
        }
        let entry: SafetensorHeaderEntry = serde_json::from_value(value)
            .map_err(|_| format!("Malformed safetensors entry for `{name}`."))?;
        let [start, end] = entry.data_offsets;
        if start > end || end > payload_len {
            return Err(format!("Out-of-bounds data offsets for tensor `{name}`."));
        }
        let elem_bytes = match entry.dtype.as_str() {
            "F32" | "I32" | "U32" => 4_u64,
            "F16" | "BF16" | "I16" | "U16" => 2_u64,
            "F64" | "I64" | "U64" => 8_u64,
            "I8" | "U8" | "BOOL" => 1_u64,
            _ => return Err(format!("Unsupported safetensors dtype `{}`.", entry.dtype)),
        };
        let elems = entry
            .shape
            .iter()
            .try_fold(1_u64, |acc, &dim| acc.checked_mul(dim as u64))
            .ok_or_else(|| format!("Tensor shape overflow for `{name}`."))?;
        let expected_bytes = elems
            .checked_mul(elem_bytes)
            .ok_or_else(|| format!("Tensor byte length overflow for `{name}`."))?;
        if end - start != expected_bytes {
            return Err(format!("Tensor byte size mismatch for `{name}`."));
        }
        max_end = max_end.max(end);
        tensors.insert(name, entry);
    }

    if max_end != payload_len {
        return Err("model.safetensors payload length does not match tensor offsets.".to_owned());
    }

    Ok(tensors)
}

fn validate_safetensors_header(weights_path: &Path, cfg: &BertConfig) -> Result<(), String> {
    let tensors = parse_safetensors_header(weights_path)?;

    let prefix = if tensors.contains_key("embeddings.word_embeddings.weight") {
        ""
    } else if tensors.contains_key("bert.embeddings.word_embeddings.weight") {
        "bert."
    } else {
        return Err("model.safetensors missing BERT embeddings weights.".to_owned());
    };

    let require_shape = |name: &str, expected: &[usize]| -> Result<(), String> {
        let full = format!("{prefix}{name}");
        let entry = tensors
            .get(&full)
            .ok_or_else(|| format!("model.safetensors missing required tensor `{full}`."))?;
        if entry.shape != expected {
            return Err(format!("Tensor `{full}` shape mismatch."));
        }
        Ok(())
    };

    let require_norm = |base: &str| -> Result<(), String> {
        let w = format!("{prefix}{base}.weight");
        let g = format!("{prefix}{base}.gamma");
        let b = format!("{prefix}{base}.bias");
        let bt = format!("{prefix}{base}.beta");
        let weight = tensors
            .get(&w)
            .or_else(|| tensors.get(&g))
            .ok_or_else(|| format!("model.safetensors missing LayerNorm weight `{base}`."))?;
        let bias = tensors
            .get(&b)
            .or_else(|| tensors.get(&bt))
            .ok_or_else(|| format!("model.safetensors missing LayerNorm bias `{base}`."))?;
        if weight.shape != [cfg.hidden_size] || bias.shape != [cfg.hidden_size] {
            return Err(format!("LayerNorm `{base}` shape mismatch."));
        }
        Ok(())
    };

    require_shape(
        "embeddings.word_embeddings.weight",
        &[cfg.vocab_size, cfg.hidden_size],
    )?;
    require_shape(
        "embeddings.position_embeddings.weight",
        &[cfg.max_position_embeddings, cfg.hidden_size],
    )?;
    require_shape(
        "embeddings.token_type_embeddings.weight",
        &[cfg.type_vocab_size, cfg.hidden_size],
    )?;
    require_norm("embeddings.LayerNorm")?;

    for idx in 0..cfg.num_hidden_layers {
        let base = format!("encoder.layer.{idx}");
        for proj in ["query", "key", "value"] {
            require_shape(
                &format!("{base}.attention.self.{proj}.weight"),
                &[cfg.hidden_size, cfg.hidden_size],
            )?;
            require_shape(
                &format!("{base}.attention.self.{proj}.bias"),
                &[cfg.hidden_size],
            )?;
        }
        require_shape(
            &format!("{base}.attention.output.dense.weight"),
            &[cfg.hidden_size, cfg.hidden_size],
        )?;
        require_shape(
            &format!("{base}.attention.output.dense.bias"),
            &[cfg.hidden_size],
        )?;
        require_norm(&format!("{base}.attention.output.LayerNorm"))?;

        require_shape(
            &format!("{base}.intermediate.dense.weight"),
            &[cfg.intermediate_size, cfg.hidden_size],
        )?;
        require_shape(
            &format!("{base}.intermediate.dense.bias"),
            &[cfg.intermediate_size],
        )?;
        require_shape(
            &format!("{base}.output.dense.weight"),
            &[cfg.hidden_size, cfg.intermediate_size],
        )?;
        require_shape(&format!("{base}.output.dense.bias"), &[cfg.hidden_size])?;
        require_norm(&format!("{base}.output.LayerNorm"))?;
    }

    Ok(())
}

/// Fast pre-activation validation of a neural BERT pack directory (`config.json`,
/// `vocab.txt`, and `model.safetensors` header & tensor shapes).
pub(crate) fn validate_neural_pack_dir(dir: &Path) -> Result<BertConfig, String> {
    let config_path = dir.join(NEURAL_CONFIG_FILENAME);
    let vocab_path = dir.join(NEURAL_VOCAB_FILENAME);
    let weights_path = dir.join(NEURAL_WEIGHTS_FILENAME);

    let cfg = load_bert_config(&config_path)?;
    let tokenizer = WordPieceTokenizer::from_file(&vocab_path)?;
    if tokenizer.vocab_len() > cfg.vocab_size {
        return Err("vocab.txt contains more tokens than config.json vocab_size.".to_owned());
    }
    validate_safetensors_header(&weights_path, &cfg)?;
    Ok(cfg)
}

struct LoadedNeuralModel {
    tokenizer: WordPieceTokenizer,
    model: CandleBertModel,
    last_used: Instant,
}

/// Lazy-loading neural embedder that keeps 0 MB resident until first inference
/// and supports deterministic unloading after idle periods.
pub(crate) struct LazyNeuralEmbedder {
    model_id: String,
    dimensions: usize,
    dir: PathBuf,
    loaded: Mutex<Option<LoadedNeuralModel>>,
}

impl LazyNeuralEmbedder {
    pub(crate) fn new(model_id: String, dimensions: usize, dir: PathBuf) -> Self {
        Self {
            model_id,
            dimensions,
            dir,
            loaded: Mutex::new(None),
        }
    }

    pub(crate) fn model_id(&self) -> &str {
        &self.model_id
    }

    pub(crate) fn dimensions(&self) -> usize {
        self.dimensions
    }

    #[cfg(test)]
    pub(crate) fn is_loaded(&self) -> bool {
        self.loaded
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .is_some()
    }

    pub(crate) fn embed_query(&self, text: &str) -> Result<Vec<f32>, String> {
        self.embed_with_max_tokens(text, QUERY_MAX_TOKENS)
    }

    pub(crate) fn embed_document(&self, text: &str) -> Result<Vec<f32>, String> {
        self.embed_with_max_tokens(text, DOC_MAX_TOKENS)
    }

    #[allow(dead_code)]
    pub(crate) fn embed(&self, text: &str) -> Result<Vec<f32>, String> {
        self.embed_with_max_tokens(text, DOC_MAX_TOKENS)
    }

    pub(crate) fn embed_with_max_tokens(
        &self,
        text: &str,
        max_tokens: usize,
    ) -> Result<Vec<f32>, String> {
        let mut guard = self
            .loaded
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if guard.is_none() {
            let tokenizer = WordPieceTokenizer::from_file(&self.dir.join(NEURAL_VOCAB_FILENAME))?;
            let model = CandleBertModel::load(
                &self.dir.join(NEURAL_CONFIG_FILENAME),
                &self.dir.join(NEURAL_WEIGHTS_FILENAME),
            )?;
            if model.hidden_size != self.dimensions {
                return Err("Loaded neural model hidden_size does not match manifest.".to_owned());
            }
            *guard = Some(LoadedNeuralModel {
                tokenizer,
                model,
                last_used: Instant::now(),
            });
        }
        let active = guard
            .as_mut()
            .ok_or_else(|| "Neural model failed to initialize.".to_owned())?;
        active.last_used = Instant::now();
        let token_ids = active.tokenizer.encode(text, max_tokens);
        active.model.encode_token_ids(&token_ids)
    }

    /// Immediately drops the loaded model tensors and tokenizer from memory.
    pub(crate) fn unload(&self) -> bool {
        let mut guard = self
            .loaded
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        guard.take().is_some()
    }

    /// Drops the loaded model if it has been idle for at least `max_idle`.
    pub(crate) fn unload_if_idle(&self, max_idle: Duration) -> bool {
        let mut guard = self
            .loaded
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if guard
            .as_ref()
            .is_some_and(|model| model.last_used.elapsed() >= max_idle)
        {
            *guard = None;
            true
        } else {
            false
        }
    }
}

#[cfg(test)]
pub(crate) mod test_fixtures {
    use std::{collections::BTreeMap, path::Path};

    use safetensors::{Dtype, tensor::TensorView};

    use super::{NEURAL_CONFIG_FILENAME, NEURAL_VOCAB_FILENAME, NEURAL_WEIGHTS_FILENAME};

    pub(crate) const SYNTHETIC_HIDDEN_SIZE: usize = 16;
    pub(crate) const SYNTHETIC_LAYERS: usize = 2;

    #[allow(clippy::struct_field_names)]
    pub(crate) struct SyntheticBertFiles {
        pub(crate) config_bytes: Vec<u8>,
        pub(crate) vocab_bytes: Vec<u8>,
        pub(crate) weights_bytes: Vec<u8>,
    }

    fn f32_to_le_bytes(values: &[f32]) -> Vec<u8> {
        let mut out = Vec::with_capacity(values.len() * 4);
        for &v in values {
            out.extend_from_slice(&v.to_le_bytes());
        }
        out
    }

    /// Deterministic lightweight 2-layer, 16-dim synthetic BERT model serialized
    /// via `safetensors::serialize` (zero network or external fixture dependency).
    ///
    /// Semantic words mapped to aligned basis vectors so cosine similarity cleanly
    /// separates matching vs unrelated texts even with tiny synthetic weights.
    #[allow(clippy::too_many_lines)]
    pub(crate) fn build_synthetic_bert_files() -> SyntheticBertFiles {
        let vocab_tokens = [
            "[PAD]",
            "[UNK]",
            "[CLS]",
            "[SEP]",
            "达",
            "人",
            "商",
            "品",
            "客",
            "诉",
            "提",
            "现",
            "influencer",
            "goods",
            "ticket",
            "payout",
            "sale",
            "record",
            "##s",
            "##ing",
            "play",
            "##er",
            "order",
            "user",
            "public",
            "id",
            ",",
            ".",
            "_",
            "hello",
            "world",
            "biobank",
        ];
        let vocab_size = vocab_tokens.len();
        let hidden = SYNTHETIC_HIDDEN_SIZE;
        let intermediate = 32_usize;
        let max_pos = 128_usize;
        let type_vocab = 2_usize;
        let heads = 4_usize;

        let config_json = serde_json::json!({
            "vocab_size": vocab_size,
            "hidden_size": hidden,
            "num_hidden_layers": SYNTHETIC_LAYERS,
            "num_attention_heads": heads,
            "intermediate_size": intermediate,
            "layer_norm_eps": 1e-12,
            "max_position_embeddings": max_pos,
            "type_vocab_size": type_vocab,
        });
        let config_bytes = serde_json::to_vec_pretty(&config_json).unwrap();
        let vocab_bytes = format!("{}\n", vocab_tokens.join("\n")).into_bytes();

        let mut raw_buffers: BTreeMap<String, (Vec<usize>, Vec<u8>)> = BTreeMap::new();
        let mut insert_f32 = |name: String, shape: Vec<usize>, data: &[f32]| {
            let expected: usize = shape.iter().product();
            assert_eq!(expected, data.len(), "shape mismatch for {name}");
            raw_buffers.insert(name, (shape, f32_to_le_bytes(data)));
        };

        // Construct semantic-friendly deterministic word embeddings.
        let mut word_emb = vec![0.0_f32; vocab_size * hidden];
        let mut set_group_vec = |tok_idx: usize, primary_dim: usize, secondary_dim: usize| {
            for d in 0..hidden {
                #[allow(clippy::cast_precision_loss)]
                let jitter = ((tok_idx * 17 + d * 31) % 7) as f32 * 0.01 - 0.03;
                word_emb[tok_idx * hidden + d] = jitter;
            }
            word_emb[tok_idx * hidden + primary_dim] = 2.0;
            word_emb[tok_idx * hidden + secondary_dim] = 1.5;
        };
        for idx in 0..vocab_size {
            set_group_vec(idx, idx % hidden, (idx + 3) % hidden);
        }
        // Align bilingual synonym pairs in embedding space for end-to-end recall tests:
        // "达"/"人"/"商"/"品" <-> "influencer"/"goods"/"sale"
        for idx in [4, 5, 6, 7, 12, 13, 16] {
            set_group_vec(idx, 0, 1);
        }
        // "客"/"诉" <-> "ticket"
        for idx in [8, 9, 14] {
            set_group_vec(idx, 4, 5);
        }
        // "提"/"现" <-> "payout"/"record"
        for idx in [10, 11, 15, 17] {
            set_group_vec(idx, 8, 9);
        }
        // [CLS] starts neutral so self-attention mixes token semantics into [CLS].
        for d in 0..hidden {
            word_emb[2 * hidden + d] = 0.05;
        }
        insert_f32(
            "embeddings.word_embeddings.weight".to_owned(),
            vec![vocab_size, hidden],
            &word_emb,
        );

        let pos_emb = vec![0.0_f32; max_pos * hidden];
        insert_f32(
            "embeddings.position_embeddings.weight".to_owned(),
            vec![max_pos, hidden],
            &pos_emb,
        );
        let type_emb = vec![0.0_f32; type_vocab * hidden];
        insert_f32(
            "embeddings.token_type_embeddings.weight".to_owned(),
            vec![type_vocab, hidden],
            &type_emb,
        );
        let ones_h = vec![1.0_f32; hidden];
        let zeros_h = vec![0.0_f32; hidden];
        insert_f32(
            "embeddings.LayerNorm.weight".to_owned(),
            vec![hidden],
            &ones_h,
        );
        insert_f32(
            "embeddings.LayerNorm.bias".to_owned(),
            vec![hidden],
            &zeros_h,
        );

        // Identity-like projection matrices so self-attention cleanly averages token representations into [CLS].
        let mut eye_h = vec![0.0_f32; hidden * hidden];
        for i in 0..hidden {
            eye_h[i * hidden + i] = 0.5;
        }
        let mut zero_q = vec![0.0_f32; hidden * hidden];
        for i in 0..hidden {
            zero_q[i * hidden + i] = 0.05;
        }
        let mut inter_w = vec![0.0_f32; intermediate * hidden];
        for i in 0..hidden {
            inter_w[i * hidden + i] = 0.25;
        }
        let zeros_inter = vec![0.0_f32; intermediate];
        let mut out_w = vec![0.0_f32; hidden * intermediate];
        for i in 0..hidden {
            out_w[i * intermediate + i] = 0.25;
        }

        for layer in 0..SYNTHETIC_LAYERS {
            let base = format!("encoder.layer.{layer}");
            insert_f32(
                format!("{base}.attention.self.query.weight"),
                vec![hidden, hidden],
                &zero_q,
            );
            insert_f32(
                format!("{base}.attention.self.query.bias"),
                vec![hidden],
                &zeros_h,
            );
            insert_f32(
                format!("{base}.attention.self.key.weight"),
                vec![hidden, hidden],
                &zero_q,
            );
            insert_f32(
                format!("{base}.attention.self.key.bias"),
                vec![hidden],
                &zeros_h,
            );
            insert_f32(
                format!("{base}.attention.self.value.weight"),
                vec![hidden, hidden],
                &eye_h,
            );
            insert_f32(
                format!("{base}.attention.self.value.bias"),
                vec![hidden],
                &zeros_h,
            );
            insert_f32(
                format!("{base}.attention.output.dense.weight"),
                vec![hidden, hidden],
                &eye_h,
            );
            insert_f32(
                format!("{base}.attention.output.dense.bias"),
                vec![hidden],
                &zeros_h,
            );
            insert_f32(
                format!("{base}.attention.output.LayerNorm.weight"),
                vec![hidden],
                &ones_h,
            );
            insert_f32(
                format!("{base}.attention.output.LayerNorm.bias"),
                vec![hidden],
                &zeros_h,
            );
            insert_f32(
                format!("{base}.intermediate.dense.weight"),
                vec![intermediate, hidden],
                &inter_w,
            );
            insert_f32(
                format!("{base}.intermediate.dense.bias"),
                vec![intermediate],
                &zeros_inter,
            );
            insert_f32(
                format!("{base}.output.dense.weight"),
                vec![hidden, intermediate],
                &out_w,
            );
            insert_f32(format!("{base}.output.dense.bias"), vec![hidden], &zeros_h);
            insert_f32(
                format!("{base}.output.LayerNorm.weight"),
                vec![hidden],
                &ones_h,
            );
            insert_f32(
                format!("{base}.output.LayerNorm.bias"),
                vec![hidden],
                &zeros_h,
            );
        }

        let views: Vec<(String, TensorView<'_>)> = raw_buffers
            .iter()
            .map(|(name, (shape, bytes))| {
                let view = TensorView::new(Dtype::F32, shape.clone(), bytes).unwrap();
                (name.clone(), view)
            })
            .collect();
        let weights_bytes = safetensors::serialize(views, None).unwrap();

        SyntheticBertFiles {
            config_bytes,
            vocab_bytes,
            weights_bytes,
        }
    }

    pub(crate) fn write_synthetic_bert_dir(dir: &Path) -> SyntheticBertFiles {
        std::fs::create_dir_all(dir).unwrap();
        let files = build_synthetic_bert_files();
        std::fs::write(dir.join(NEURAL_CONFIG_FILENAME), &files.config_bytes).unwrap();
        std::fs::write(dir.join(NEURAL_VOCAB_FILENAME), &files.vocab_bytes).unwrap();
        std::fs::write(dir.join(NEURAL_WEIGHTS_FILENAME), &files.weights_bytes).unwrap();
        files
    }
}

#[cfg(test)]
mod tests {
    use super::{
        test_fixtures::{SYNTHETIC_HIDDEN_SIZE, write_synthetic_bert_dir},
        *,
    };

    #[test]
    fn wordpiece_tokenizer_handles_cjk_english_punctuation_subwords_and_truncation() {
        let vocab = [
            "[PAD]", "[UNK]", "[CLS]", "[SEP]", "达", "人", "play", "##ing", "##s", "hello",
            "world", ",", "!", "。",
        ]
        .join("\n");
        let tok = WordPieceTokenizer::from_vocab_str(&vocab).unwrap();

        // Mixed CJK + uppercase English + punctuation + ## subword + control char stripping.
        let ids = tok.encode("达人\u{0007} PLAYING, Hello!。unknownword", 64);
        assert_eq!(
            ids,
            vec![
                2,  // [CLS]
                4,  // 达
                5,  // 人
                6,  // play
                7,  // ##ing
                11, // ,
                9,  // hello
                12, // !
                13, // 。
                1,  // [UNK] for unknownword
                3,  // [SEP]
            ]
        );

        // Overlong word (>100 chars) falls back to [UNK].
        let long_word = "a".repeat(101);
        assert_eq!(tok.encode(&long_word, 64), vec![2, 1, 3]);

        // Truncation preserves [CLS] at start and [SEP] at end within max_tokens.
        let truncated = tok.encode("达人 playing hello world", 5);
        assert_eq!(truncated.len(), 5);
        assert_eq!(truncated[0], 2);
        assert_eq!(truncated[4], 3);
        assert_eq!(truncated, vec![2, 4, 5, 6, 3]);
    }

    #[test]
    fn lazy_neural_embedder_loads_lazily_is_deterministic_unloads_idle_and_rejects_corrupt_packs() {
        let dir = tempfile::tempdir().unwrap();
        write_synthetic_bert_dir(dir.path());

        let cfg = validate_neural_pack_dir(dir.path()).unwrap();
        assert_eq!(cfg.hidden_size, SYNTHETIC_HIDDEN_SIZE);

        let embedder = LazyNeuralEmbedder::new(
            "synthetic-bge-test".to_owned(),
            SYNTHETIC_HIDDEN_SIZE,
            dir.path().to_path_buf(),
        );
        // 0 MB resident before first call.
        assert!(!embedder.is_loaded());

        let v1 = embedder.embed_query("达人商品").unwrap();
        assert!(embedder.is_loaded());
        assert_eq!(v1.len(), SYNTHETIC_HIDDEN_SIZE);
        let norm: f32 = v1.iter().map(|x| x * x).sum::<f32>().sqrt();
        assert!((norm - 1.0).abs() < 1e-4, "expected unit norm, got {norm}");

        // Deterministic output across calls.
        let v2 = embedder.embed_query("达人商品").unwrap();
        assert_eq!(v1, v2);

        // Semantically aligned synthetic query/doc has higher cosine than unrelated doc.
        let doc_match = embedder.embed_document("influencer sale goods").unwrap();
        let doc_other = embedder.embed_document("payout record").unwrap();
        let sim_match: f32 = v1.iter().zip(&doc_match).map(|(a, b)| a * b).sum();
        let sim_other: f32 = v1.iter().zip(&doc_other).map(|(a, b)| a * b).sum();
        assert!(
            sim_match > 0.7 && sim_match > sim_other + 0.3,
            "expected sim_match ({sim_match}) >> sim_other ({sim_other})"
        );

        // Idle unload drops tensors deterministically and reloads cleanly on next call.
        assert!(!embedder.unload_if_idle(Duration::from_hours(1)));
        assert!(embedder.is_loaded());
        assert!(embedder.unload_if_idle(Duration::ZERO));
        assert!(!embedder.is_loaded());
        let v3 = embedder.embed_query("达人商品").unwrap();
        assert!(embedder.is_loaded());
        assert_eq!(v1, v3);

        // Corrupt safetensors fails validation and embed gracefully without panicking.
        let bad_dir = tempfile::tempdir().unwrap();
        write_synthetic_bert_dir(bad_dir.path());
        std::fs::write(
            bad_dir.path().join(NEURAL_WEIGHTS_FILENAME),
            b"not-a-safetensors",
        )
        .unwrap();
        assert!(validate_neural_pack_dir(bad_dir.path()).is_err());
        let bad_embedder = LazyNeuralEmbedder::new(
            "bad-pack".to_owned(),
            SYNTHETIC_HIDDEN_SIZE,
            bad_dir.path().to_path_buf(),
        );
        assert!(bad_embedder.embed_query("达人").is_err());
        assert!(!bad_embedder.is_loaded());
    }
}
