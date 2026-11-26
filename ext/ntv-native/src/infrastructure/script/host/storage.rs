//! The global `storage`: the plugin's own persistent key-values, isolated by plugin id so plugins cannot see each other's.
//! It holds a login state, a refreshed token, a directory cache and so on (every call gets a new script environment, so top-level variables do not survive).
//!
//! - `storage.get(key)` → a string or `null`; `storage.set(key, value)` (the value must be a string);
//!   `storage.remove(key)`; `storage.keys()` → every key.
//!

use std::{cell::RefCell, collections::BTreeMap, collections::HashMap, path::PathBuf};

use rquickjs::{Coerced, Ctx, Exception, Function, Object, Value as JsValue};

use super::{host, js_error};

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

pub(super) fn install<'js>(ctx: &Ctx<'js>) -> rquickjs::Result<()> {
    let storage = Object::new(ctx.clone())?;
    storage.set("get", Function::new(ctx.clone(), get)?)?;
    storage.set("set", Function::new(ctx.clone(), set)?)?;
    storage.set("remove", Function::new(ctx.clone(), remove)?)?;
    storage.set("keys", Function::new(ctx.clone(), keys)?)?;
    ctx.globals().set("storage", storage)
}

fn get(ctx: Ctx<'_>, key: Coerced<String>) -> rquickjs::Result<Option<String>> {
    let host = host(&ctx)?;
    Ok(host.services.storage.load(&host.plugin).remove(&key.0))
}

fn set<'js>(ctx: Ctx<'js>, key: Coerced<String>, value: JsValue<'js>) -> rquickjs::Result<()> {
    let Some(value) = value.as_string().map(|s| s.to_string()).transpose()? else {
        return Err(Exception::throw_type(
            &ctx,
            "storage.set 的值应为字符串（对象请先 JSON.stringify）",
        ));
    };
    let host = host(&ctx)?;
    let mut entries = host.services.storage.load(&host.plugin);
    entries.insert(key.0, value);
    let size: usize = entries.iter().map(|(k, v)| k.len() + v.len()).sum();
    if size > MAX_BYTES {
        return Err(js_error(
            &ctx,
            format!("插件存储已满（上限 {} KB）", MAX_BYTES / 1024),
        ));
    }
    host.services.storage.save(&host.plugin, &entries);
    Ok(())
}

fn remove(ctx: Ctx<'_>, key: Coerced<String>) -> rquickjs::Result<()> {
    let host = host(&ctx)?;
    let mut entries = host.services.storage.load(&host.plugin);
    if entries.remove(&key.0).is_some() {
        host.services.storage.save(&host.plugin, &entries);
    }
    Ok(())
}

fn keys(ctx: Ctx<'_>) -> rquickjs::Result<Vec<String>> {
    let host = host(&ctx)?;
    Ok(host
        .services
        .storage
        .load(&host.plugin)
        .into_keys()
        .collect())
}
