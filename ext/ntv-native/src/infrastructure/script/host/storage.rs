//! The global `storage`: the plugin's own persistent key-values, isolated by plugin id so plugins cannot see each other's.
//! It holds a login state, a refreshed token, a directory cache and so on (every call gets a new script environment, so top-level variables do not survive).
//!
//! - `storage.get(key)` → a string or `null`; `storage.set(key, value)` (the value must be a string);
//!   `storage.remove(key)`; `storage.keys()` → every key.
//!

use std::{cell::RefCell, collections::BTreeMap, collections::HashMap, path::PathBuf};

use boa_engine::{
    Context, JsResult, JsString, JsValue, NativeFunction, js_string, object::ObjectInitializer,
    property::Attribute,
};

use super::{host, js_error, string_arg};

/// Each plugin's storage limit (the bytes of keys and values together).
pub const MAX_BYTES: usize = 256 * 1024;

pub type Entries = BTreeMap<String, String>;

pub trait PluginStorage {
    fn load(&self, plugin: &str) -> Entries;
    fn save(&self, plugin: &str, entries: &Entries);
}

#[derive(Default)]
pub struct MemoryStorage {
    data: RefCell<HashMap<String, Entries>>,
}

impl PluginStorage for MemoryStorage {
    fn load(&self, plugin: &str) -> Entries {
        self.data.borrow().get(plugin).cloned().unwrap_or_default()
    }

    fn save(&self, plugin: &str, entries: &Entries) {
        let mut data = self.data.borrow_mut();
        if entries.is_empty() {
            data.remove(plugin);
        } else {
            data.insert(plugin.to_owned(), entries.clone());
        }
    }
}

pub struct FileStorage {
    dir: Option<PathBuf>,
    cache: MemoryStorage,
    loaded: RefCell<std::collections::HashSet<String>>,
}

impl FileStorage {
    pub fn new(dir: Option<PathBuf>) -> Self {
        Self {
            dir: dir.map(|d| d.join("plugin-storage")),
            cache: MemoryStorage::default(),
            loaded: RefCell::default(),
        }
    }

    fn path(&self, plugin: &str) -> Option<PathBuf> {
        // A plugin id only holds lowercase letters, digits and -_. (the manifest is validated), so it can be a file name directly
        Some(self.dir.as_ref()?.join(format!("{plugin}.json")))
    }
}

impl PluginStorage for FileStorage {
    fn load(&self, plugin: &str) -> Entries {
        if self.loaded.borrow_mut().insert(plugin.to_owned()) {
            let entries = self
                .path(plugin)
                .and_then(|p| std::fs::read_to_string(p).ok())
                .and_then(|text| serde_json::from_str::<Entries>(&text).ok())
                .unwrap_or_default();
            self.cache.save(plugin, &entries);
        }
        self.cache.load(plugin)
    }

    fn save(&self, plugin: &str, entries: &Entries) {
        self.loaded.borrow_mut().insert(plugin.to_owned());
        self.cache.save(plugin, entries);
        let Some(path) = self.path(plugin) else {
            return;
        };
        let result = if entries.is_empty() {
            std::fs::remove_file(&path).or_else(|e| match e.kind() {
                std::io::ErrorKind::NotFound => Ok(()),
                _ => Err(e),
            })
        } else {
            path.parent()
                .map_or(Ok(()), std::fs::create_dir_all)
                .and_then(|()| {
                    std::fs::write(&path, serde_json::to_string(entries).unwrap_or_default())
                })
        };
        if let Err(e) = result {
            log::warn!("ntv.plugin[{plugin}]: 保存插件存储失败：{e}");
        }
    }
}

pub(super) fn install(context: &mut Context) -> JsResult<()> {
    let storage = ObjectInitializer::new(context)
        .function(NativeFunction::from_fn_ptr(get), js_string!("get"), 1)
        .function(NativeFunction::from_fn_ptr(set), js_string!("set"), 2)
        .function(NativeFunction::from_fn_ptr(remove), js_string!("remove"), 1)
        .function(NativeFunction::from_fn_ptr(keys), js_string!("keys"), 0)
        .build();
    context.register_global_property(js_string!("storage"), storage, Attribute::all())
}

fn get(_: &JsValue, args: &[JsValue], context: &mut Context) -> JsResult<JsValue> {
    let key = string_arg(args, 0, context)?;
    let host = host(context)?;
    Ok(match host.services.storage.load(&host.plugin).get(&key) {
        Some(value) => JsString::from(value.as_str()).into(),
        None => JsValue::null(),
    })
}

fn set(_: &JsValue, args: &[JsValue], context: &mut Context) -> JsResult<JsValue> {
    let key = string_arg(args, 0, context)?;
    let Some(value) = args.get(1).and_then(JsValue::as_string) else {
        return Err(js_error(
            "storage.set 的值应为字符串（对象请先 JSON.stringify）",
        ));
    };
    let value = value.to_std_string_escaped();
    let host = host(context)?;
    let mut entries = host.services.storage.load(&host.plugin);
    entries.insert(key, value);
    let size: usize = entries.iter().map(|(k, v)| k.len() + v.len()).sum();
    if size > MAX_BYTES {
        return Err(js_error(format!(
            "插件存储已满（上限 {} KB）",
            MAX_BYTES / 1024
        )));
    }
    host.services.storage.save(&host.plugin, &entries);
    Ok(JsValue::undefined())
}

fn remove(_: &JsValue, args: &[JsValue], context: &mut Context) -> JsResult<JsValue> {
    let key = string_arg(args, 0, context)?;
    let host = host(context)?;
    let mut entries = host.services.storage.load(&host.plugin);
    if entries.remove(&key).is_some() {
        host.services.storage.save(&host.plugin, &entries);
    }
    Ok(JsValue::undefined())
}

fn keys(_: &JsValue, _: &[JsValue], context: &mut Context) -> JsResult<JsValue> {
    let host = host(context)?;
    let keys: Vec<serde_json::Value> = host
        .services
        .storage
        .load(&host.plugin)
        .into_keys()
        .map(serde_json::Value::String)
        .collect();
    JsValue::from_json(&serde_json::Value::Array(keys), context)
}
