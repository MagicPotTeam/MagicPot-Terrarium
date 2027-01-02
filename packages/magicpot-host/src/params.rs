//! Reading the parameters of a request. Anything wrong here is a `bad-request`:
//! the message says which parameter and why.

use serde_json::{Map, Value};

use crate::npath;

pub type Params = Map<String, Value>;

pub fn string<'a>(params: &'a Params, key: &str) -> Result<&'a str, String> {
    match params.get(key) {
        Some(Value::String(value)) => Ok(value),
        Some(_) => Err(format!("`{key}` must be a string")),
        None => Err(format!("`{key}` is required")),
    }
}

/// A parameter that may be absent or `null`.
pub fn opt_string<'a>(params: &'a Params, key: &str) -> Result<Option<&'a str>, String> {
    match params.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value)) => Ok(Some(value)),
        Some(_) => Err(format!("`{key}` must be a string or null")),
    }
}

/// A parameter that is a list of strings; absent is an empty list.
pub fn string_list(params: &Params, key: &str) -> Result<Vec<String>, String> {
    match params.get(key) {
        None | Some(Value::Null) => Ok(Vec::new()),
        Some(Value::Array(items)) => items
            .iter()
            .map(|item| {
                item.as_str()
                    .map(str::to_string)
                    .ok_or_else(|| format!("`{key}` must be a list of strings"))
            })
            .collect(),
        Some(_) => Err(format!("`{key}` must be a list")),
    }
}

/// A parameter that is a list of objects; absent is an empty list.
pub fn object_list(params: &Params, key: &str) -> Result<Vec<Params>, String> {
    match params.get(key) {
        None | Some(Value::Null) => Ok(Vec::new()),
        Some(Value::Array(items)) => items
            .iter()
            .map(|item| {
                item.as_object()
                    .cloned()
                    .ok_or_else(|| format!("`{key}` must be a list of objects"))
            })
            .collect(),
        Some(_) => Err(format!("`{key}` must be a list")),
    }
}

pub fn boolean(params: &Params, key: &str) -> Result<bool, String> {
    match params.get(key) {
        Some(Value::Bool(value)) => Ok(*value),
        Some(_) => Err(format!("`{key}` must be a boolean")),
        None => Err(format!("`{key}` is required")),
    }
}

/// A directory or file the application names: absolute, without NUL. The check is
/// the same for every path, so that one rule decides what reaches the disk.
pub fn path(params: &Params, key: &str) -> Result<String, String> {
    let value = string(params, key)?;
    validate_path(value, key)
}

pub fn opt_path(params: &Params, key: &str) -> Result<Option<String>, String> {
    opt_string(params, key)?
        .map(|value| validate_path(value, key))
        .transpose()
}

pub fn validate_path(value: &str, key: &str) -> Result<String, String> {
    if !npath::is_absolute(value) {
        return Err(format!("`{key}` must be an absolute path"));
    }
    if value.contains('\0') {
        return Err(format!("`{key}` must not contain NUL"));
    }
    Ok(value.to_string())
}

/// A name that becomes part of a path: a string without NUL.
pub fn name(params: &Params, key: &str) -> Result<String, String> {
    let value = string(params, key)?;
    validate_name(value, key)
}

pub fn opt_name(params: &Params, key: &str) -> Result<Option<String>, String> {
    opt_string(params, key)?
        .map(|value| validate_name(value, key))
        .transpose()
}

pub fn validate_name(value: &str, key: &str) -> Result<String, String> {
    if value.contains('\0') {
        return Err(format!("`{key}` must not contain NUL"));
    }
    Ok(value.to_string())
}

/// A string that becomes part of a file name (`suffix`, `stage`): a string without
/// NUL, not empty, with no path separator in it.
pub fn file_name_part(params: &Params, key: &str) -> Result<String, String> {
    let value = name(params, key)?;
    if value.is_empty() || value.contains(['/', '\\']) {
        return Err(format!("`{key}` must be a non-empty file name part"));
    }
    Ok(value)
}

/// The text of a file, as it is.
pub fn text(params: &Params, key: &str) -> Result<String, String> {
    string(params, key).map(str::to_string)
}
