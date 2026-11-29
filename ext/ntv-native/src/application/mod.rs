//! The application layer: the use cases the UI is built on. Every extension point calls plugins through the plugin runtime ([`runtime`]).

pub mod builtins;
pub mod catalog;
#[cfg(test)]
mod doc_examples;
#[cfg(test)]
mod doc_examples_smb;
pub mod login;
pub mod resolver;
pub mod runtime;
pub mod source;
pub mod theme;
