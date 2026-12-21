pub mod infra;
pub mod services;

// Re-exported from `adomap_core` so `crate::domain` keeps its layer position below `services`.
pub use adomap_core::domain;
