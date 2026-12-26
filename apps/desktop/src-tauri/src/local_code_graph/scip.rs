//! Zero-dependency hardened streaming SCIP protobuf wire decoder.
//!
//! Enforces strict size, nesting, cardinality, compression, path-safety, and
//! privacy drop-list invariants. Never persists document text, docstrings,
//! signature documentation, diagnostics, project roots, or raw SCIP symbol URIs.

use std::{
    cmp::Reverse,
    collections::{BTreeSet, BinaryHeap, HashMap, HashSet},
};

use sha2::{Digest, Sha256};

use crate::code_view::table_links::{
    classify_language_label, is_safe_mcp_relative_path, is_sensitive_code_path,
};

use super::{EdgeKind, GraphEdgeRecord, GraphSymbolRecord, sanitize_short_name};

pub(crate) const MAX_SCIP_FILE_BYTES: usize = 64 * 1024 * 1024;
pub(crate) const MAX_SCIP_NESTING_DEPTH: usize = 8;
pub(crate) const MAX_SCIP_DOCUMENTS: usize = 50_000;
pub(crate) const MAX_SCIP_SYMBOLS: usize = 250_000;
pub(crate) const MAX_SCIP_OCCURRENCES: usize = 2_000_000;
pub(crate) const MAX_SCIP_STORED_EDGES: usize = 1_000_000;
pub(crate) const MAX_DEFS_PER_DOCUMENT: usize = 20_000;
pub(crate) const MAX_SCIP_RELS_PER_SYMBOL: usize = 256;
pub(crate) const MAX_PATH_BYTES: usize = 2_048;
pub(crate) const MAX_SYMBOL_BYTES: usize = 1_024;
pub(crate) const MAX_NAME_CHARS: usize = 128;
pub(crate) const MAX_LANG_CHARS: usize = 64;

const ROLE_DEFINITION: i32 = 1 << 0;
const ROLE_IMPORT: i32 = 1 << 1;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct DecodedScipIndex {
    pub documents_indexed: usize,
    pub documents_dropped: usize,
    pub symbols_dropped: usize,
    pub indexed_paths: BTreeSet<String>,
    pub symbols: Vec<GraphSymbolRecord>,
    pub edges: Vec<GraphEdgeRecord>,
}

#[derive(Default)]
struct RawSymbolInfo {
    raw_symbol: String,
    kind: u32,
    display_name: String,
    relationships: Vec<RawRelationship>,
}

struct RawRelationship {
    target_symbol: String,
    is_reference: bool,
    is_implementation: bool,
}

struct RawOccurrence {
    start_line: u32,
    end_line: u32,
    enclosing_start_line: Option<u32>,
    enclosing_end_line: Option<u32>,
    raw_symbol: String,
    roles: i32,
}

#[derive(Default)]
struct RawDocument {
    relative_path: String,
    language: String,
    symbols: Vec<RawSymbolInfo>,
    occurrences: Vec<RawOccurrence>,
}

#[derive(Default)]
struct DecodeCounters {
    documents: usize,
    symbols: usize,
    occurrences: usize,
}

struct WireReader<'a> {
    buf: &'a [u8],
    pos: usize,
}

impl<'a> WireReader<'a> {
    const fn new(buf: &'a [u8]) -> Self {
        Self { buf, pos: 0 }
    }

    const fn is_eof(&self) -> bool {
        self.pos >= self.buf.len()
    }

    fn read_varint(&mut self) -> Result<u64, String> {
        let mut value = 0_u64;
        for shift_idx in 0..10_u32 {
            let Some(&byte) = self.buf.get(self.pos) else {
                return Err("Unexpected EOF while decoding SCIP varint.".to_owned());
            };
            self.pos += 1;
            if shift_idx == 9 && (byte > 0x01) {
                return Err("SCIP varint overflowed 64-bit bounds.".to_owned());
            }
            value |= u64::from(byte & 0x7f) << (shift_idx * 7);
            if (byte & 0x80) == 0 {
                return Ok(value);
            }
        }
        Err("SCIP varint exceeded 10-byte limit.".to_owned())
    }

    fn read_tag(&mut self) -> Result<(u32, u8), String> {
        let raw = self.read_varint()?;
        let wire_type =
            u8::try_from(raw & 0x07).map_err(|_| "Invalid SCIP wire tag.".to_owned())?;
        let field_number =
            u32::try_from(raw >> 3).map_err(|_| "SCIP field number overflow.".to_owned())?;
        if field_number == 0 {
            return Err("SCIP protobuf field number cannot be zero.".to_owned());
        }
        if !matches!(wire_type, 0 | 1 | 2 | 5) {
            return Err(format!("Unsupported SCIP protobuf wire type {wire_type}."));
        }
        Ok((field_number, wire_type))
    }

    fn read_len_slice(&mut self) -> Result<&'a [u8], String> {
        let raw_len = self.read_varint()?;
        let len = usize::try_from(raw_len)
            .map_err(|_| "SCIP length-delimited field exceeds addressable memory.".to_owned())?;
        let remaining = self.buf.len().saturating_sub(self.pos);
        if len > remaining {
            return Err("SCIP length-delimited field exceeds remaining input.".to_owned());
        }
        let slice = &self.buf[self.pos..self.pos + len];
        self.pos += len;
        Ok(slice)
    }

    fn read_utf8_capped(&mut self, max_bytes: usize, label: &str) -> Result<String, String> {
        let bytes = self.read_len_slice()?;
        if bytes.len() > max_bytes {
            return Err(format!(
                "SCIP {label} exceeded maximum byte length ({max_bytes})."
            ));
        }
        std::str::from_utf8(bytes)
            .map(ToOwned::to_owned)
            .map_err(|_| format!("SCIP {label} is not valid UTF-8."))
    }

    fn skip_field(&mut self, wire_type: u8) -> Result<(), String> {
        match wire_type {
            0 => {
                let _ = self.read_varint()?;
                Ok(())
            }
            1 => {
                if self.buf.len().saturating_sub(self.pos) < 8 {
                    return Err("Unexpected EOF while skipping 64-bit SCIP field.".to_owned());
                }
                self.pos += 8;
                Ok(())
            }
            2 => {
                let _ = self.read_len_slice()?;
                Ok(())
            }
            5 => {
                if self.buf.len().saturating_sub(self.pos) < 4 {
                    return Err("Unexpected EOF while skipping 32-bit SCIP field.".to_owned());
                }
                self.pos += 4;
                Ok(())
            }
            _ => Err(format!("Unsupported SCIP protobuf wire type {wire_type}.")),
        }
    }
}

fn check_uncompressed_magic(bytes: &[u8]) -> Result<(), String> {
    if bytes.starts_with(&[0x1f, 0x8b]) {
        return Err(
            "Compressed gzip SCIP archives are not supported; supply raw .scip.".to_owned(),
        );
    }
    if bytes.starts_with(&[0x50, 0x4b, 0x03, 0x04])
        || bytes.starts_with(&[0x50, 0x4b, 0x05, 0x06])
        || bytes.starts_with(&[0x50, 0x4b, 0x07, 0x08])
    {
        return Err("Compressed zip SCIP archives are not supported; supply raw .scip.".to_owned());
    }
    if bytes.starts_with(&[0x28, 0xb5, 0x2f, 0xfd]) {
        return Err(
            "Compressed zstd SCIP archives are not supported; supply raw .scip.".to_owned(),
        );
    }
    Ok(())
}

fn enter_depth(depth: usize) -> Result<usize, String> {
    let next = depth + 1;
    if next > MAX_SCIP_NESTING_DEPTH {
        return Err(format!(
            "SCIP message nesting exceeded maximum depth ({MAX_SCIP_NESTING_DEPTH})."
        ));
    }
    Ok(next)
}

pub(crate) fn decode_scip_index(bytes: &[u8]) -> Result<DecodedScipIndex, String> {
    if bytes.is_empty() {
        return Err("SCIP index file is empty.".to_owned());
    }
    if bytes.len() > MAX_SCIP_FILE_BYTES {
        return Err(format!(
            "SCIP index exceeds maximum supported size ({MAX_SCIP_FILE_BYTES} bytes)."
        ));
    }
    check_uncompressed_magic(bytes)?;

    let mut counters = DecodeCounters::default();
    let mut reader = WireReader::new(bytes);
    let mut raw_docs = Vec::new();
    let mut external_symbols = Vec::new();

    while !reader.is_eof() {
        let (field, wire) = reader.read_tag()?;
        match (field, wire) {
            // Index.metadata (field 1): validate wire structure, drop all content (incl. project_root).
            (1, 2) => {
                let slice = reader.read_len_slice()?;
                skip_metadata_wire(slice, enter_depth(0)?)?;
            }
            // Index.documents (field 2)
            (2, 2) => {
                counters.documents += 1;
                if counters.documents > MAX_SCIP_DOCUMENTS {
                    return Err(format!(
                        "SCIP index exceeded maximum document limit ({MAX_SCIP_DOCUMENTS})."
                    ));
                }
                let slice = reader.read_len_slice()?;
                raw_docs.push(decode_document(slice, enter_depth(0)?, &mut counters)?);
            }
            // Index.external_symbols (field 3)
            (3, 2) => {
                counters.symbols += 1;
                if counters.symbols > MAX_SCIP_SYMBOLS {
                    return Err(format!(
                        "SCIP index exceeded maximum symbol limit ({MAX_SCIP_SYMBOLS})."
                    ));
                }
                let slice = reader.read_len_slice()?;
                external_symbols.push(decode_symbol_info(slice, enter_depth(0)?)?);
            }
            (_, wire_type) => reader.skip_field(wire_type)?,
        }
    }

    Ok(assemble_graph(raw_docs, external_symbols))
}

fn skip_metadata_wire(bytes: &[u8], depth: usize) -> Result<(), String> {
    let mut reader = WireReader::new(bytes);
    while !reader.is_eof() {
        let (field, wire) = reader.read_tag()?;
        match (field, wire) {
            // Drop project_root (field 2 or 3) and tool_info without allocating.
            (2 | 3, 2) => {
                let _ = reader.read_len_slice()?;
            }
            (_, wire_type) => {
                let _ = depth;
                reader.skip_field(wire_type)?;
            }
        }
    }
    Ok(())
}

fn skip_document_wire(bytes: &[u8], depth: usize) -> Result<(), String> {
    let mut reader = WireReader::new(bytes);
    while !reader.is_eof() {
        let (field, wire) = reader.read_tag()?;
        match (field, wire) {
            // Recursively enforce nesting depth if a signature_documentation Document nests symbols.
            (3, 2) => {
                let sub = reader.read_len_slice()?;
                skip_symbol_info_wire(sub, enter_depth(depth)?)?;
            }
            (_, wire_type) => reader.skip_field(wire_type)?,
        }
    }
    Ok(())
}

fn skip_symbol_info_wire(bytes: &[u8], depth: usize) -> Result<(), String> {
    let mut reader = WireReader::new(bytes);
    while !reader.is_eof() {
        let (field, wire) = reader.read_tag()?;
        match (field, wire) {
            // SymbolInformation.signature_documentation (field 7) is a Document message in SCIP.
            (7, 2) => {
                let sub = reader.read_len_slice()?;
                skip_document_wire(sub, enter_depth(depth)?)?;
            }
            (_, wire_type) => reader.skip_field(wire_type)?,
        }
    }
    Ok(())
}

fn decode_document(
    bytes: &[u8],
    depth: usize,
    counters: &mut DecodeCounters,
) -> Result<RawDocument, String> {
    let mut doc = RawDocument::default();
    let mut reader = WireReader::new(bytes);
    while !reader.is_eof() {
        let (field, wire) = reader.read_tag()?;
        match (field, wire) {
            // Document.relative_path (field 1)
            (1, 2) => {
                doc.relative_path = reader.read_utf8_capped(MAX_PATH_BYTES, "relative_path")?;
            }
            // Document.occurrences (field 2)
            (2, 2) => {
                counters.occurrences += 1;
                if counters.occurrences > MAX_SCIP_OCCURRENCES {
                    return Err(format!(
                        "SCIP index exceeded maximum occurrence limit ({MAX_SCIP_OCCURRENCES})."
                    ));
                }
                let slice = reader.read_len_slice()?;
                if let Some(occ) = decode_occurrence(slice, enter_depth(depth)?)? {
                    doc.occurrences.push(occ);
                }
            }
            // Document.symbols (field 3)
            (3, 2) => {
                counters.symbols += 1;
                if counters.symbols > MAX_SCIP_SYMBOLS {
                    return Err(format!(
                        "SCIP index exceeded maximum symbol limit ({MAX_SCIP_SYMBOLS})."
                    ));
                }
                let slice = reader.read_len_slice()?;
                doc.symbols
                    .push(decode_symbol_info(slice, enter_depth(depth)?)?);
            }
            // Document.language (field 4)
            (4, 2) => {
                let raw_lang = reader.read_utf8_capped(MAX_LANG_CHARS * 4, "language")?;
                doc.language = sanitize_language(&raw_lang);
            }
            // Document.text (field 5) — MANDATORY PRIVACY DROP without allocating.
            (5, 2) => {
                let _ = reader.read_len_slice()?;
            }
            (_, wire_type) => reader.skip_field(wire_type)?,
        }
    }
    Ok(doc)
}

fn decode_symbol_info(bytes: &[u8], depth: usize) -> Result<RawSymbolInfo, String> {
    let mut info = RawSymbolInfo::default();
    let mut reader = WireReader::new(bytes);
    while !reader.is_eof() {
        let (field, wire) = reader.read_tag()?;
        match (field, wire) {
            // SymbolInformation.symbol (field 1)
            (1, 2) => {
                info.raw_symbol = reader.read_utf8_capped(MAX_SYMBOL_BYTES, "symbol")?;
            }
            // SymbolInformation.documentation (field 3) — MANDATORY PRIVACY DROP.
            (3, 2) => {
                let _ = reader.read_len_slice()?;
            }
            // SymbolInformation.relationships (field 4)
            (4, 2) => {
                let slice = reader.read_len_slice()?;
                let rel_depth = enter_depth(depth)?;
                if info.relationships.len() < MAX_SCIP_RELS_PER_SYMBOL {
                    if let Some(rel) = decode_relationship(slice, rel_depth)? {
                        info.relationships.push(rel);
                    }
                } else {
                    // Still validate wire framing without storing beyond cap.
                    let _ = decode_relationship(slice, rel_depth)?;
                }
            }
            // SymbolInformation.kind (field 5)
            (5, 0) => {
                info.kind = u32::try_from(reader.read_varint()?).unwrap_or(0);
            }
            // SymbolInformation.display_name (field 6)
            (6, 2) => {
                let raw_display = reader.read_utf8_capped(MAX_SYMBOL_BYTES, "display_name")?;
                info.display_name = raw_display;
            }
            // SymbolInformation.signature_documentation (field 7) — MANDATORY PRIVACY DROP
            // while still enforcing nesting depth on nested Document wire messages.
            (7, 2) => {
                let slice = reader.read_len_slice()?;
                skip_document_wire(slice, enter_depth(depth)?)?;
            }
            (_, wire_type) => reader.skip_field(wire_type)?,
        }
    }
    Ok(info)
}

fn decode_relationship(bytes: &[u8], _depth: usize) -> Result<Option<RawRelationship>, String> {
    let mut target_symbol = String::new();
    let mut is_reference = false;
    let mut is_implementation = false;
    let mut reader = WireReader::new(bytes);
    while !reader.is_eof() {
        let (field, wire) = reader.read_tag()?;
        match (field, wire) {
            (1, 2) => {
                target_symbol = reader.read_utf8_capped(MAX_SYMBOL_BYTES, "relationship.symbol")?;
            }
            (2, 0) => {
                is_reference = reader.read_varint()? != 0;
            }
            (3, 0) => {
                is_implementation = reader.read_varint()? != 0;
            }
            (_, wire_type) => reader.skip_field(wire_type)?,
        }
    }
    if target_symbol.is_empty() {
        return Ok(None);
    }
    Ok(Some(RawRelationship {
        target_symbol,
        is_reference,
        is_implementation,
    }))
}

fn decode_occurrence(bytes: &[u8], _depth: usize) -> Result<Option<RawOccurrence>, String> {
    let mut range_vals = [0_u32; 4];
    let mut range_len = 0_usize;
    let mut enclosing_vals = [0_u32; 4];
    let mut enclosing_len = 0_usize;
    let mut raw_symbol = String::new();
    let mut roles = 0_i32;
    let mut reader = WireReader::new(bytes);

    while !reader.is_eof() {
        let (field, wire) = reader.read_tag()?;
        match (field, wire) {
            // Occurrence.range (field 1): packed LEN or unpacked varint
            (1, 2) => {
                decode_packed_u32(reader.read_len_slice()?, &mut range_vals, &mut range_len)?;
            }
            (1, 0) => push_bounded_u32(reader.read_varint()?, &mut range_vals, &mut range_len),
            // Occurrence.symbol (field 2)
            (2, 2) => {
                raw_symbol = reader.read_utf8_capped(MAX_SYMBOL_BYTES, "occurrence.symbol")?;
            }
            // Occurrence.symbol_roles (field 3)
            (3, 0) => {
                roles = i32::try_from(reader.read_varint()?).unwrap_or(0);
            }
            // Occurrence.enclosing_range (field 7): packed LEN or unpacked varint
            (7, 2) => {
                decode_packed_u32(
                    reader.read_len_slice()?,
                    &mut enclosing_vals,
                    &mut enclosing_len,
                )?;
            }
            (7, 0) => {
                push_bounded_u32(
                    reader.read_varint()?,
                    &mut enclosing_vals,
                    &mut enclosing_len,
                );
            }
            // Privacy drop-list (override_documentation fields 4/5, diagnostics field 6) and
            // any unknown fields are skipped without allocating.
            (_, wire_type) => reader.skip_field(wire_type)?,
        }
    }

    if raw_symbol.is_empty() {
        return Ok(None);
    }
    let (start_line, end_line) = parse_scip_line_span(&range_vals[..range_len]).unwrap_or((1, 1));
    let enclosing = parse_scip_line_span(&enclosing_vals[..enclosing_len]);
    Ok(Some(RawOccurrence {
        start_line,
        end_line,
        enclosing_start_line: enclosing.map(|(s, _)| s),
        enclosing_end_line: enclosing.map(|(_, e)| e),
        raw_symbol,
        roles,
    }))
}

fn push_bounded_u32(val: u64, out: &mut [u32; 4], len: &mut usize) {
    if *len < out.len() {
        out[*len] = u32::try_from(val).unwrap_or(u32::MAX);
        *len += 1;
    }
}

fn decode_packed_u32(bytes: &[u8], out: &mut [u32; 4], len: &mut usize) -> Result<(), String> {
    let mut reader = WireReader::new(bytes);
    while !reader.is_eof() {
        let val = reader.read_varint()?;
        push_bounded_u32(val, out, len);
    }
    Ok(())
}

fn parse_scip_line_span(vals: &[u32]) -> Option<(u32, u32)> {
    match vals {
        [start_line, _, _] => {
            let line = start_line.saturating_add(1);
            Some((line, line))
        }
        [start_line, _, end_line, _] => {
            let start = start_line.saturating_add(1);
            let end = end_line.saturating_add(1).max(start);
            Some((start, end))
        }
        _ => None,
    }
}

type SymbolMetaMap = HashMap<String, (u32, String)>;
type EdgeDedupSet = HashSet<(String, String, EdgeKind, String, u32)>;

fn filter_safe_documents(
    raw_docs: Vec<RawDocument>,
    dropped_sensitive_symbols: &mut HashSet<String>,
) -> (Vec<RawDocument>, usize) {
    let mut safe_docs = Vec::new();
    let mut documents_dropped = 0usize;
    for doc in raw_docs {
        if !is_safe_mcp_relative_path(&doc.relative_path) {
            documents_dropped += 1;
            for sym in &doc.symbols {
                if !sym.raw_symbol.is_empty() {
                    dropped_sensitive_symbols
                        .insert(canonical_raw_key(&doc.relative_path, &sym.raw_symbol));
                    dropped_sensitive_symbols.insert(sym.raw_symbol.clone());
                }
            }
            for occ in &doc.occurrences {
                if (occ.roles & ROLE_DEFINITION) != 0 && !occ.raw_symbol.is_empty() {
                    dropped_sensitive_symbols
                        .insert(canonical_raw_key(&doc.relative_path, &occ.raw_symbol));
                    dropped_sensitive_symbols.insert(occ.raw_symbol.clone());
                }
            }
            continue;
        }
        safe_docs.push(doc);
    }
    (safe_docs, documents_dropped)
}

fn collect_symbol_metadata(
    safe_docs: &[RawDocument],
    external_symbols: Vec<RawSymbolInfo>,
    dropped_sensitive_symbols: &mut HashSet<String>,
) -> SymbolMetaMap {
    let mut symbol_meta: SymbolMetaMap = HashMap::new();
    let mut checked_safe_raw: HashSet<String> = HashSet::new();
    let mut safe_tokens: HashSet<String> = HashSet::new();

    for ext in external_symbols {
        if ext.raw_symbol.is_empty() {
            continue;
        }
        if dropped_sensitive_symbols.contains(&ext.raw_symbol) {
            continue;
        }
        if !checked_safe_raw.contains(&ext.raw_symbol) {
            if is_sensitive_or_absolute_symbol_cached(&ext.raw_symbol, &mut safe_tokens) {
                dropped_sensitive_symbols.insert(ext.raw_symbol);
                continue;
            }
            checked_safe_raw.insert(ext.raw_symbol.clone());
        }
        symbol_meta
            .entry(ext.raw_symbol)
            .or_insert((ext.kind, ext.display_name));
    }

    for doc in safe_docs {
        for sym in &doc.symbols {
            if sym.raw_symbol.is_empty() {
                continue;
            }
            if dropped_sensitive_symbols.contains(&sym.raw_symbol) {
                continue;
            }
            if !checked_safe_raw.contains(&sym.raw_symbol) {
                if is_sensitive_or_absolute_symbol_cached(&sym.raw_symbol, &mut safe_tokens) {
                    dropped_sensitive_symbols.insert(sym.raw_symbol.clone());
                    continue;
                }
                checked_safe_raw.insert(sym.raw_symbol.clone());
            }
            let key = canonical_raw_key(&doc.relative_path, &sym.raw_symbol);
            symbol_meta
                .entry(key)
                .and_modify(|(k, d)| {
                    if *k == 0 && sym.kind != 0 {
                        *k = sym.kind;
                    }
                    if d.is_empty() && !sym.display_name.is_empty() {
                        d.clone_from(&sym.display_name);
                    }
                })
                .or_insert_with(|| (sym.kind, sym.display_name.clone()));
            for rel in &sym.relationships {
                if !dropped_sensitive_symbols.contains(&rel.target_symbol)
                    && !checked_safe_raw.contains(&rel.target_symbol)
                {
                    if is_sensitive_or_absolute_symbol_cached(&rel.target_symbol, &mut safe_tokens)
                    {
                        dropped_sensitive_symbols.insert(rel.target_symbol.clone());
                    } else {
                        checked_safe_raw.insert(rel.target_symbol.clone());
                    }
                }
            }
        }
        for occ in &doc.occurrences {
            if !dropped_sensitive_symbols.contains(&occ.raw_symbol)
                && !checked_safe_raw.contains(&occ.raw_symbol)
            {
                if is_sensitive_or_absolute_symbol_cached(&occ.raw_symbol, &mut safe_tokens) {
                    dropped_sensitive_symbols.insert(occ.raw_symbol.clone());
                } else {
                    checked_safe_raw.insert(occ.raw_symbol.clone());
                }
            }
        }
    }
    symbol_meta
}

struct DefSpan {
    start: u32,
    end: u32,
    symbol_id: String,
    has_enclosing: bool,
    is_local: bool,
}

struct DocDefSpans {
    primary: Vec<DefSpan>,
    fallback: Vec<DefSpan>,
}

struct GraphAssemblyState {
    indexed_paths: BTreeSet<String>,
    symbols_by_id: HashMap<String, GraphSymbolRecord>,
    id_cache: HashMap<String, String>,
    edges_seen: EdgeDedupSet,
    edges: Vec<GraphEdgeRecord>,
    symbols_dropped: usize,
}

impl GraphAssemblyState {
    fn cached_symbol_id(&mut self, canon: &str) -> String {
        if let Some(existing) = self.id_cache.get(canon) {
            return existing.clone();
        }
        let id = opaque_symbol_id(canon);
        self.id_cache.insert(canon.to_owned(), id.clone());
        id
    }

    fn collect_doc_definitions(
        &mut self,
        doc: &RawDocument,
        language: &str,
        symbol_meta: &SymbolMetaMap,
        dropped: &HashSet<String>,
    ) -> DocDefSpans {
        self.indexed_paths.insert(doc.relative_path.clone());
        let mut primary = Vec::new();
        let mut fallback = Vec::new();
        let mut seen_spans: HashSet<(u32, u32, String)> = HashSet::new();

        for occ in &doc.occurrences {
            if (occ.roles & ROLE_DEFINITION) == 0 {
                continue;
            }
            let canon = canonical_raw_key(&doc.relative_path, &occ.raw_symbol);
            if is_dropped_symbol(dropped, &occ.raw_symbol, &canon) {
                self.symbols_dropped += 1;
                continue;
            }
            let sym_id = self.cached_symbol_id(&canon);
            let has_enclosing =
                occ.enclosing_start_line.is_some() || occ.enclosing_end_line.is_some();
            let start_line = occ.enclosing_start_line.unwrap_or(occ.start_line);
            let end_line = occ
                .enclosing_end_line
                .unwrap_or(occ.end_line)
                .max(start_line);

            let (kind_num, display_name) = symbol_meta
                .get(&canon)
                .or_else(|| symbol_meta.get(&occ.raw_symbol))
                .map_or((0, ""), |(k, d)| (*k, d.as_str()));
            let name = derive_sanitized_symbol_name(&occ.raw_symbol, display_name);
            let kind = scip_kind_label(kind_num, &occ.raw_symbol).to_owned();

            let is_local = occ.raw_symbol.starts_with("local ");
            let is_non_callable_or_leaf = matches!(
                kind.as_str(),
                "variable" | "parameter" | "field" | "constant" | "property"
            );
            let wants_span = if !is_local && !is_non_callable_or_leaf {
                primary.len() < MAX_DEFS_PER_DOCUMENT
            } else {
                primary.len() + fallback.len() < MAX_DEFS_PER_DOCUMENT
            };
            if wants_span && seen_spans.insert((start_line, end_line, sym_id.clone())) {
                let span = DefSpan {
                    start: start_line,
                    end: end_line,
                    symbol_id: sym_id.clone(),
                    has_enclosing,
                    is_local,
                };
                if !is_local && !is_non_callable_or_leaf {
                    primary.push(span);
                } else {
                    fallback.push(span);
                }
            }

            self.symbols_by_id
                .entry(sym_id.clone())
                .and_modify(|existing| {
                    existing.start_line = existing.start_line.min(start_line);
                    existing.end_line = existing.end_line.max(end_line);
                })
                .or_insert_with(|| GraphSymbolRecord {
                    symbol_id: sym_id,
                    name,
                    kind,
                    rel_path: doc.relative_path.clone(),
                    start_line,
                    end_line,
                    language: language.to_owned(),
                });
        }
        let remaining_for_fallback = MAX_DEFS_PER_DOCUMENT.saturating_sub(primary.len());
        if fallback.len() > remaining_for_fallback {
            fallback.truncate(remaining_for_fallback);
        }
        DocDefSpans { primary, fallback }
    }

    fn collect_doc_symbol_relations(
        &mut self,
        doc: &RawDocument,
        language: &str,
        dropped: &HashSet<String>,
    ) {
        for sym in &doc.symbols {
            if sym.raw_symbol.is_empty() {
                continue;
            }
            let canon = canonical_raw_key(&doc.relative_path, &sym.raw_symbol);
            if is_dropped_symbol(dropped, &sym.raw_symbol, &canon) {
                self.symbols_dropped += 1;
                continue;
            }
            let sym_id = self.cached_symbol_id(&canon);
            self.symbols_by_id
                .entry(sym_id.clone())
                .or_insert_with(|| GraphSymbolRecord {
                    symbol_id: sym_id.clone(),
                    name: derive_sanitized_symbol_name(&sym.raw_symbol, &sym.display_name),
                    kind: scip_kind_label(sym.kind, &sym.raw_symbol).to_owned(),
                    rel_path: doc.relative_path.clone(),
                    start_line: 1,
                    end_line: 1,
                    language: language.to_owned(),
                });

            for rel in &sym.relationships {
                if self.edges.len() >= MAX_SCIP_STORED_EDGES {
                    break;
                }
                let target_canon = canonical_raw_key(&doc.relative_path, &rel.target_symbol);
                if is_dropped_symbol(dropped, &rel.target_symbol, &target_canon) {
                    continue;
                }
                let to_id = self.cached_symbol_id(&target_canon);
                if to_id == sym_id {
                    continue;
                }
                let edge_kind = if rel.is_implementation {
                    EdgeKind::Implements
                } else if rel.is_reference {
                    EdgeKind::References
                } else {
                    continue;
                };
                let line = self.symbols_by_id.get(&sym_id).map_or(1, |s| s.start_line);
                self.push_edge(&sym_id, to_id, edge_kind, &doc.relative_path, line);
            }
        }
    }

    fn collect_doc_occurrence_edges(
        &mut self,
        doc: &RawDocument,
        def_spans: DocDefSpans,
        symbol_meta: &SymbolMetaMap,
        dropped: &HashSet<String>,
    ) {
        if def_spans.primary.is_empty() && def_spans.fallback.is_empty() {
            return;
        }
        let mut ref_indices: Vec<usize> = doc
            .occurrences
            .iter()
            .enumerate()
            .filter_map(|(idx, occ)| ((occ.roles & ROLE_DEFINITION) == 0).then_some(idx))
            .collect();
        if ref_indices.is_empty() {
            return;
        }
        ref_indices.sort_by_key(|&idx| (doc.occurrences[idx].start_line, idx));

        let mut primary_sweep = SpanSweepMatcher::new(def_spans.primary);
        let mut fallback_sweep = SpanSweepMatcher::new(def_spans.fallback);

        for idx in ref_indices {
            if self.edges.len() >= MAX_SCIP_STORED_EDGES {
                break;
            }
            let occ = &doc.occurrences[idx];
            let target_canon = canonical_raw_key(&doc.relative_path, &occ.raw_symbol);
            if is_dropped_symbol(dropped, &occ.raw_symbol, &target_canon) {
                continue;
            }
            let Some(from_id) =
                resolve_enclosing_caller(&mut primary_sweep, &mut fallback_sweep, occ.start_line)
            else {
                continue;
            };
            let to_id = self.cached_symbol_id(&target_canon);
            if from_id == to_id {
                continue;
            }
            let edge_kind = if (occ.roles & ROLE_IMPORT) != 0 {
                EdgeKind::Imports
            } else {
                let target_kind = symbol_meta
                    .get(&target_canon)
                    .or_else(|| symbol_meta.get(&occ.raw_symbol))
                    .map_or(0, |(k, _)| *k);
                if is_callable_scip_symbol(target_kind, &occ.raw_symbol) {
                    EdgeKind::Calls
                } else {
                    EdgeKind::References
                }
            };
            self.push_edge(
                from_id,
                to_id,
                edge_kind,
                &doc.relative_path,
                occ.start_line,
            );
        }
    }

    fn push_edge(
        &mut self,
        from_id: &str,
        to_id: String,
        edge_kind: EdgeKind,
        rel_path: &str,
        line: u32,
    ) {
        let dedup = (
            from_id.to_owned(),
            to_id.clone(),
            edge_kind,
            rel_path.to_owned(),
            line,
        );
        if self.edges_seen.insert(dedup) {
            self.edges.push(GraphEdgeRecord {
                from_symbol_id: from_id.to_owned(),
                to_symbol_id: to_id,
                edge_kind,
                rel_path: rel_path.to_owned(),
                line,
            });
        }
    }
}

type ActiveSpanEntry = Reverse<(u32, Reverse<u32>, u32, usize)>;

struct SpanSweepMatcher {
    spans: Vec<DefSpan>,
    cursor: usize,
    /// Min-heap ordered by `(span_len, Reverse(start), end, idx)` so the narrowest
    /// (innermost) covering span is always at the top after lazy-popping expired spans.
    active: BinaryHeap<ActiveSpanEntry>,
    last_preceding: Option<usize>,
}

impl SpanSweepMatcher {
    fn new(mut spans: Vec<DefSpan>) -> Self {
        spans.sort_by(|a, b| {
            a.start
                .cmp(&b.start)
                .then_with(|| b.end.cmp(&a.end))
                .then_with(|| a.symbol_id.cmp(&b.symbol_id))
        });
        Self {
            spans,
            cursor: 0,
            active: BinaryHeap::new(),
            last_preceding: None,
        }
    }

    fn advance(&mut self, line: u32) {
        while self.cursor < self.spans.len() && self.spans[self.cursor].start <= line {
            let idx = self.cursor;
            let span = &self.spans[idx];
            self.last_preceding = Some(idx);
            if span.end >= line {
                let len = span.end.saturating_sub(span.start);
                self.active
                    .push(Reverse((len, Reverse(span.start), span.end, idx)));
            }
            self.cursor += 1;
        }
        while let Some(&Reverse((_, _, end, _))) = self.active.peek() {
            if end < line {
                self.active.pop();
            } else {
                break;
            }
        }
    }

    fn enclosing(&self) -> Option<&DefSpan> {
        self.active
            .peek()
            .map(|&Reverse((_, _, _, idx))| &self.spans[idx])
    }

    fn preceding(&self) -> Option<&DefSpan> {
        self.last_preceding.map(|idx| &self.spans[idx])
    }
}

fn resolve_enclosing_caller<'a>(
    primary: &'a mut SpanSweepMatcher,
    fallback: &'a mut SpanSweepMatcher,
    line: u32,
) -> Option<&'a str> {
    primary.advance(line);
    fallback.advance(line);

    if let Some(span) = primary.enclosing() {
        return Some(span.symbol_id.as_str());
    }
    if let Some(span) = primary.preceding()
        && !span.has_enclosing
    {
        return Some(span.symbol_id.as_str());
    }
    if let Some(span) = fallback.enclosing()
        && !span.is_local
    {
        return Some(span.symbol_id.as_str());
    }
    if let Some(span) = primary.preceding() {
        return Some(span.symbol_id.as_str());
    }
    if let Some(span) = fallback.enclosing() {
        return Some(span.symbol_id.as_str());
    }
    fallback.preceding().map(|span| span.symbol_id.as_str())
}

fn assemble_graph(
    raw_docs: Vec<RawDocument>,
    external_symbols: Vec<RawSymbolInfo>,
) -> DecodedScipIndex {
    let mut dropped_sensitive_symbols: HashSet<String> = HashSet::new();
    let (safe_docs, documents_dropped) =
        filter_safe_documents(raw_docs, &mut dropped_sensitive_symbols);
    let symbol_meta =
        collect_symbol_metadata(&safe_docs, external_symbols, &mut dropped_sensitive_symbols);

    let mut state = GraphAssemblyState {
        indexed_paths: BTreeSet::new(),
        symbols_by_id: HashMap::new(),
        id_cache: HashMap::new(),
        edges_seen: HashSet::new(),
        edges: Vec::new(),
        symbols_dropped: 0,
    };

    // Pass 1: collect all symbol definitions across ALL documents first so out-of-order
    // `Document.symbols` entries in another document never clobber the defining doc's
    // `rel_path` / `start_line`.
    let mut doc_pass1: Vec<(String, DocDefSpans)> = Vec::with_capacity(safe_docs.len());
    for doc in &safe_docs {
        let language = if doc.language.is_empty() {
            classify_language_label(&doc.relative_path)
                .unwrap_or("unknown")
                .to_owned()
        } else {
            doc.language.clone()
        };
        let def_spans =
            state.collect_doc_definitions(doc, &language, &symbol_meta, &dropped_sensitive_symbols);
        doc_pass1.push((language, def_spans));
    }

    // Pass 2: emit symbol relationships and occurrence edges against the complete definition map.
    for (doc, (language, def_spans)) in safe_docs.iter().zip(doc_pass1) {
        state.collect_doc_symbol_relations(doc, &language, &dropped_sensitive_symbols);
        state.collect_doc_occurrence_edges(
            doc,
            def_spans,
            &symbol_meta,
            &dropped_sensitive_symbols,
        );
    }

    let dropped_ids: HashSet<String> = dropped_sensitive_symbols
        .iter()
        .map(|raw| opaque_symbol_id(raw))
        .collect();
    state
        .symbols_by_id
        .retain(|id, _| !dropped_ids.contains(id));
    state.edges.retain(|edge| {
        !dropped_ids.contains(&edge.from_symbol_id) && !dropped_ids.contains(&edge.to_symbol_id)
    });

    let mut symbols: Vec<GraphSymbolRecord> = state.symbols_by_id.into_values().collect();
    symbols.sort_by(|a, b| {
        a.rel_path
            .cmp(&b.rel_path)
            .then_with(|| a.start_line.cmp(&b.start_line))
            .then_with(|| a.symbol_id.cmp(&b.symbol_id))
    });
    state.edges.sort_by(|a, b| {
        a.rel_path
            .cmp(&b.rel_path)
            .then_with(|| a.line.cmp(&b.line))
            .then_with(|| a.from_symbol_id.cmp(&b.from_symbol_id))
            .then_with(|| a.to_symbol_id.cmp(&b.to_symbol_id))
    });

    DecodedScipIndex {
        documents_indexed: state.indexed_paths.len(),
        documents_dropped,
        symbols_dropped: state.symbols_dropped,
        indexed_paths: state.indexed_paths,
        symbols,
        edges: state.edges,
    }
}

fn canonical_raw_key(rel_path: &str, raw_symbol: &str) -> String {
    if raw_symbol.starts_with("local ") {
        format!("local:{rel_path}:{raw_symbol}")
    } else {
        raw_symbol.to_owned()
    }
}

fn is_dropped_symbol(dropped: &HashSet<String>, raw: &str, canon: &str) -> bool {
    dropped.contains(raw) || dropped.contains(canon)
}

pub(crate) fn opaque_symbol_id(raw_symbol: &str) -> String {
    let digest = hex::encode(Sha256::digest(raw_symbol.as_bytes()));
    digest[..32].to_owned()
}

pub(crate) fn is_sensitive_or_absolute_symbol(raw: &str) -> bool {
    is_sensitive_or_absolute_symbol_impl(raw, None)
}

fn is_sensitive_or_absolute_symbol_cached(raw: &str, safe_tokens: &mut HashSet<String>) -> bool {
    is_sensitive_or_absolute_symbol_impl(raw, Some(safe_tokens))
}

fn is_sensitive_or_absolute_symbol_impl(
    raw: &str,
    mut safe_tokens: Option<&mut HashSet<String>>,
) -> bool {
    let trimmed = raw.trim_start();
    if trimmed.starts_with('/') || raw.contains("\\\\") {
        return true;
    }
    if raw.contains(['/', '\\', ':']) {
        let lower = raw.to_ascii_lowercase();
        if lower.contains("/users/")
            || lower.contains("/home/")
            || lower.contains("/private/")
            || lower.contains("/var/folders/")
            || lower.contains("/etc/")
            || lower.contains("/root/")
            || lower.contains("/tmp/")
            || lower.contains("/opt/")
            || lower.contains("/srv/")
            || lower.contains("/var/")
            || lower.contains("/volumes/")
            || lower.contains("/mnt/")
            || lower.contains("file://")
            || lower.contains("c:\\")
            || lower.contains("c:/")
            || has_windows_drive_path(&lower)
        {
            return true;
        }
    }

    // Extract candidate path fragments from SCIP descriptor syntax (backticked segments,
    // whitespace-delimited tokens, and slash-delimited segments).
    if !raw.contains(char::is_whitespace) && is_sensitive_code_path(raw) {
        return true;
    }
    for token in raw.split(|ch: char| ch.is_whitespace() || ch == '`' || ch == '\'' || ch == '"') {
        let cleaned = token.trim_matches(|ch: char| {
            matches!(
                ch,
                '/' | '#' | '.' | '(' | ')' | '[' | ']' | ':' | ';' | ','
            )
        });
        if cleaned.is_empty() {
            continue;
        }
        if safe_tokens
            .as_deref()
            .is_some_and(|cache| cache.contains(cleaned))
        {
            continue;
        }
        if is_sensitive_code_path(cleaned) {
            return true;
        }
        // Check path segments within descriptor chains like `src/auth/db_secrets.ts/load()`
        if cleaned.contains(['/', '\\']) {
            for segment in cleaned.split(['/', '\\']) {
                let seg_clean = segment.split('#').next().unwrap_or(segment);
                if seg_clean.is_empty()
                    || safe_tokens
                        .as_deref()
                        .is_some_and(|cache| cache.contains(seg_clean))
                {
                    continue;
                }
                if is_sensitive_code_path(seg_clean) {
                    return true;
                }
                if let Some(cache) = safe_tokens.as_deref_mut()
                    && cache.len() < 4_096
                {
                    cache.insert(seg_clean.to_owned());
                }
            }
        }
        if let Some(cache) = safe_tokens.as_deref_mut()
            && cache.len() < 4_096
        {
            cache.insert(cleaned.to_owned());
        }
    }
    false
}

fn has_windows_drive_path(lower: &str) -> bool {
    let bytes = lower.as_bytes();
    bytes
        .windows(3)
        .any(|w| w[0].is_ascii_lowercase() && w[1] == b':' && (w[2] == b'\\' || w[2] == b'/'))
}

fn derive_sanitized_symbol_name(raw_symbol: &str, display_name: &str) -> String {
    let trimmed_display = display_name.trim();
    if !trimmed_display.is_empty()
        && !trimmed_display.starts_with('/')
        && !trimmed_display.starts_with('\\')
        && !is_sensitive_or_absolute_symbol(trimmed_display)
    {
        let cleaned = sanitize_short_name(trimmed_display, MAX_NAME_CHARS);
        if !cleaned.is_empty() {
            return cleaned;
        }
    }

    // Extract final identifier segment from SCIP descriptor chain.
    let descriptor_part = raw_symbol.rsplit(' ').next().unwrap_or(raw_symbol);
    let stripped = descriptor_part.trim_end_matches(['.', '#', '/', '!', ':', '(', ')']);
    let candidate = stripped
        .rsplit(['/', '#', '.', ':'])
        .map(|seg| seg.trim_matches('`'))
        .map(|seg| seg.split('(').next().unwrap_or(seg))
        .find(|seg| !seg.is_empty())
        .unwrap_or("symbol");

    let cleaned = sanitize_short_name(candidate, MAX_NAME_CHARS);
    if cleaned.is_empty() {
        "symbol".to_owned()
    } else {
        cleaned
    }
}

fn sanitize_language(raw: &str) -> String {
    let cleaned: String = raw
        .trim()
        .chars()
        .filter(|ch| {
            !ch.is_control() && (ch.is_ascii_alphanumeric() || matches!(ch, '_' | '-' | '+' | '#'))
        })
        .take(MAX_LANG_CHARS)
        .map(|ch| ch.to_ascii_lowercase())
        .collect();
    cleaned
}

fn is_callable_scip_symbol(kind: u32, raw_symbol: &str) -> bool {
    matches!(kind, 9 | 17 | 26) || raw_symbol.ends_with("().")
}

fn scip_kind_label(kind: u32, raw_symbol: &str) -> &'static str {
    match kind {
        7 => "class",
        8 => "constant",
        9 => "constructor",
        11 => "enum",
        12 => "enum_member",
        15 => "field",
        17 => "function",
        21 => "interface",
        26 => "method",
        29 | 30 | 35 => "module",
        37 => "parameter",
        41 => "property",
        49 => "struct",
        53 => "trait",
        54 | 55 => "type",
        61 => "variable",
        _ => {
            if raw_symbol.ends_with("().") {
                "function"
            } else if raw_symbol.ends_with('#') {
                "type"
            } else if raw_symbol.ends_with('/') {
                "module"
            } else {
                "symbol"
            }
        }
    }
}
