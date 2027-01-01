//! JSON storage compatible with existing AgentSplit files.
//! Mutations are serialized across handles and processes; replacements are atomic.
use serde_json::Value;
use std::{
    collections::BTreeMap,
    fmt,
    fs::{self, File, OpenOptions},
    io::{self, Read, Write},
    path::{Path, PathBuf},
    sync::Arc,
};

pub type Result<T> = std::result::Result<T, StoreError>;
pub type Transform = Arc<dyn Fn(Value) -> Result<Value> + Send + Sync>;

#[derive(Debug)]
pub struct StoreError {
    pub code: &'static str,
    pub status: u16,
    message: String,
}

impl StoreError {
    pub fn new(code: &'static str, status: u16, message: impl Into<String>) -> Self {
        Self {
            code,
            status,
            message: message.into(),
        }
    }
}
impl fmt::Display for StoreError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.message.fmt(formatter)
    }
}
impl std::error::Error for StoreError {}
impl From<io::Error> for StoreError {
    fn from(error: io::Error) -> Self {
        Self::new("STORE_IO", 500, error.to_string())
    }
}
impl From<serde_json::Error> for StoreError {
    fn from(error: serde_json::Error) -> Self {
        Self::new("STORE_CORRUPT", 500, error.to_string())
    }
}

#[derive(Clone)]
pub struct StoreSpec {
    pub file: PathBuf,
    pub version: Option<u32>,
    pub defaults: Value,
    pub migrations: BTreeMap<u32, Transform>,
    pub validate: Option<Transform>,
    pub quarantine: bool,
    pub max_bytes: usize,
}

impl StoreSpec {
    pub fn new(file: impl Into<PathBuf>, defaults: Value) -> Self {
        Self {
            file: file.into(),
            version: None,
            defaults,
            migrations: BTreeMap::new(),
            validate: None,
            quarantine: true,
            max_bytes: 16 * 1024 * 1024,
        }
    }
}

#[derive(Clone)]
pub struct JsonStore {
    spec: Arc<StoreSpec>,
}

impl JsonStore {
    pub fn new(mut spec: StoreSpec) -> Result<Self> {
        if spec.file.as_os_str().is_empty()
            || spec.version == Some(0)
            || spec.max_bytes == 0
            || spec.max_bytes > usize::MAX / 2 - 1
            || !spec.defaults.is_object()
        {
            return Err(StoreError::new(
                "STORE_CONFIG",
                500,
                "Invalid JSON store configuration",
            ));
        }
        spec.file = std::path::absolute(&spec.file)?;
        Ok(Self {
            spec: Arc::new(spec),
        })
    }

    pub fn file(&self) -> &Path {
        &self.spec.file
    }
    pub fn read(&self) -> Result<Value> {
        self.locked(|| self.read_unlocked(true))
    }
    /// Read and validate under the store lock without rewriting or quarantining the
    /// source. A migration can publish to another store before retiring this file.
    pub fn with_snapshot<T>(&self, inspect: impl FnOnce(Value) -> Result<T>) -> Result<T> {
        self.locked(|| inspect(self.read_unlocked(false)?))
    }
    pub fn write(&self, value: Value) -> Result<Value> {
        self.locked(|| self.write_unlocked(value))
    }
    pub fn update(&self, change: impl FnOnce(Value) -> Result<Value>) -> Result<Value> {
        self.locked(|| self.write_unlocked(change(self.read_unlocked(true)?)?))
    }
    pub fn reset(&self) -> Result<Value> {
        self.write(self.spec.defaults.clone())
    }

    /// Restore the exact pre-migration bytes so an older application can read them.
    pub fn rollback(&self, version: u32) -> Result<Value> {
        self.locked(|| {
            let bytes = self.read_bounded(&suffix(self.file(), &format!(".bak-v{version}")))?;
            let value: Value = serde_json::from_slice(&bytes)?;
            if !value.is_object() || source_version(&value)? != version {
                return Err(StoreError::new(
                    "STORE_VERSION",
                    409,
                    "Backup version does not match",
                ));
            }
            self.replace(&bytes)?;
            Ok(value)
        })
    }

    fn locked<T>(&self, operation: impl FnOnce() -> Result<T>) -> Result<T> {
        let parent = self
            .file()
            .parent()
            .ok_or_else(|| StoreError::new("STORE_CONFIG", 500, "Store has no parent directory"))?;
        fs::create_dir_all(parent)?;
        // Separate from legacy panes.json.lock; the descriptor releases the lock on exit.
        let lock = private_options()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(suffix(self.file(), ".rust-lock"))?;
        lock.lock()?;
        operation()
    }

    fn checked(&self, mut value: Value) -> Result<Value> {
        if !value.is_object() {
            return Err(StoreError::new(
                "STORE_CORRUPT",
                500,
                "Store data must be an object",
            ));
        }
        if let Some(version) = self.spec.version {
            value["version"] = version.into();
        }
        if let Some(validate) = &self.spec.validate {
            value = validate(value)?;
        }
        if !value.is_object() {
            return Err(StoreError::new(
                "STORE_CORRUPT",
                500,
                "Validator must return an object",
            ));
        }
        if let Some(version) = self.spec.version {
            value["version"] = version.into();
        }
        Ok(value)
    }

    fn read_bounded(&self, file: &Path) -> Result<Vec<u8>> {
        let mut bytes = Vec::new();
        File::open(file)?
            .take((self.spec.max_bytes * 2 + 1) as u64)
            .read_to_end(&mut bytes)?;
        if bytes.len() > self.spec.max_bytes * 2 {
            return Err(StoreError::new(
                "STORE_TOO_LARGE",
                413,
                "Store exceeds read limit",
            ));
        }
        Ok(bytes)
    }

    fn read_unlocked(&self, persist: bool) -> Result<Value> {
        // Inspect the I/O kind before converting it into the public store error.
        match fs::metadata(self.file()) {
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                return self.checked(self.spec.defaults.clone());
            }
            Err(error) => return Err(error.into()),
            Ok(_) => {}
        }
        let raw = self.read_bounded(self.file())?;
        let parsed = match serde_json::from_slice::<Value>(&raw) {
            Ok(value) if value.is_object() => value,
            _ if persist && self.spec.quarantine => return self.repair_corrupt(),
            _ => {
                return Err(StoreError::new(
                    "STORE_CORRUPT",
                    500,
                    "Store contains invalid JSON data",
                ));
            }
        };
        let Some(target) = self.spec.version else {
            return self.checked(parsed);
        };
        let from = source_version(&parsed)?;
        if from > target {
            return Err(StoreError::new(
                "STORE_VERSION_AHEAD",
                409,
                format!("Store version {from} exceeds supported version {target}"),
            ));
        }
        let mut value = parsed;
        for version in from..target {
            let migrate = self.spec.migrations.get(&version).ok_or_else(|| {
                StoreError::new(
                    "STORE_MIGRATION_MISSING",
                    500,
                    format!("Missing migration {version}"),
                )
            })?;
            value = migrate(value)?;
        }
        let checked = self.checked(value)?;
        if persist && from < target {
            // Refuse migration when the recovery copy cannot be secured.
            let backup = suffix(self.file(), &format!(".bak-v{from}"));
            let mut temp = tempfile::Builder::new()
                .prefix(".agentsplit-backup-")
                .tempfile_in(self.file().parent().unwrap())?;
            temp.write_all(&raw)?;
            temp.as_file().sync_all()?;
            match temp.persist_noclobber(&backup) {
                Ok(_) => {}
                Err(error) if error.error.kind() == io::ErrorKind::AlreadyExists => {
                    if self.read_bounded(&backup)? != raw {
                        return Err(StoreError::new(
                            "STORE_BACKUP_CONFLICT",
                            409,
                            "Existing migration backup does not match the source file",
                        ));
                    }
                }
                Err(error) => return Err(error.error.into()),
            }
            self.write_unlocked(checked)
        } else {
            Ok(checked)
        }
    }

    fn repair_corrupt(&self) -> Result<Value> {
        let fallback = self.checked(self.spec.defaults.clone())?;
        let mut name = self.file().file_name().unwrap().to_os_string();
        name.push(".corrupt-");
        let quarantine = tempfile::Builder::new()
            .prefix(&name)
            .tempfile_in(self.file().parent().unwrap())?;
        // The temporary placeholder provides an unused, private name in the same directory.
        fs::rename(self.file(), quarantine.path())?;
        quarantine
            .keep()
            .map_err(|error| StoreError::from(error.error))?;
        Ok(fallback)
    }

    fn write_unlocked(&self, value: Value) -> Result<Value> {
        let value = self.checked(value)?;
        let mut bytes = serde_json::to_vec_pretty(&value)?;
        bytes.push(b'\n');
        if bytes.len() > self.spec.max_bytes {
            return Err(StoreError::new(
                "STORE_TOO_LARGE",
                413,
                "Store exceeds write limit",
            ));
        }
        self.replace(&bytes)?;
        Ok(value)
    }

    fn replace(&self, bytes: &[u8]) -> Result<()> {
        let mut temp = tempfile::Builder::new()
            .prefix(".agentsplit-")
            .suffix(".tmp")
            .tempfile_in(self.file().parent().unwrap())?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let permissions = fs::metadata(self.file())
                .map(|meta| meta.permissions())
                .unwrap_or_else(|_| fs::Permissions::from_mode(0o600));
            temp.as_file().set_permissions(permissions)?;
        }
        temp.write_all(bytes)?;
        temp.as_file().sync_all()?;
        temp.persist(self.file())
            .map_err(|error| StoreError::from(error.error))?;
        #[cfg(unix)]
        File::open(self.file().parent().unwrap())?.sync_all()?;
        Ok(())
    }
}

fn private_options() -> OpenOptions {
    #[allow(unused_mut)]
    let mut options = OpenOptions::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options
}

fn suffix(file: &Path, ending: &str) -> PathBuf {
    let mut path = file.as_os_str().to_os_string();
    path.push(ending);
    path.into()
}

fn source_version(value: &Value) -> Result<u32> {
    match value.get("version") {
        None => Ok(1),
        Some(value) => value
            .as_u64()
            .and_then(|value| u32::try_from(value).ok())
            .filter(|value| *value > 0)
            .ok_or_else(|| StoreError::new("STORE_VERSION", 409, "Invalid store version")),
    }
}
