//! 笔记正文文件读写：临时文件（fsync）、Windows 安全替换、sha256 哈希。

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

use sha2::{Digest, Sha256};

/// 笔记正文文件路径：`<notes_dir>/<uuid>.md`
pub fn note_file_path(notes_dir: &Path, note_id: &str) -> PathBuf {
    notes_dir.join(format!("{note_id}.md"))
}

/// 保存用临时文件路径：`<notes_dir>/<uuid>.md.tmp`（与正文同目录）
pub fn tmp_file_path(notes_dir: &Path, note_id: &str) -> PathBuf {
    notes_dir.join(format!("{note_id}.md.tmp"))
}

/// 写入临时文件并 fsync：替换正式文件之前，新内容必须已经持久化。
pub fn write_tmp_fsync(tmp_path: &Path, content: &str) -> std::io::Result<()> {
    let mut file = fs::File::create(tmp_path)?;
    file.write_all(content.as_bytes())?;
    file.flush()?;
    file.sync_all()
}

/// 用临时文件替换正式文件。
///
/// Windows 上 `fs::rename` 在目标已存在时会失败，因此先删除旧文件再 rename
/// （design.md §10）；这一步的中间态由 `pending_file_operations` 记录兜底，
/// 重启恢复可按哈希收敛。
pub fn replace_file(tmp_path: &Path, target_path: &Path) -> std::io::Result<()> {
    if target_path.exists() {
        fs::remove_file(target_path)?;
    }
    fs::rename(tmp_path, target_path)
}

/// 读取文本文件。
pub fn read_file(path: &Path) -> std::io::Result<String> {
    fs::read_to_string(path)
}

/// 文件内容 sha256 hex；文件不存在返回 `None`，其余 IO 错误向上传播。
pub fn file_hash_hex(path: &Path) -> std::io::Result<Option<String>> {
    match fs::read(path) {
        Ok(bytes) => Ok(Some(sha256_hex(&bytes))),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(err),
    }
}

/// sha256 的十六进制表示（小写）。
pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    format!("{:x}", hasher.finalize())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sha256_matches_known_vector() {
        // echo -n "hello" | sha256sum
        assert_eq!(
            sha256_hex(b"hello"),
            "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824"
        );
        assert_eq!(
            sha256_hex(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
    }

    #[test]
    fn tmp_write_and_replace_both_when_target_absent_and_present() {
        let dir = tempfile::tempdir().unwrap();
        let tmp = dir.path().join("n.md.tmp");
        let target = dir.path().join("n.md");

        write_tmp_fsync(&tmp, "第一版").unwrap();
        // 目标不存在（首次写入，例如 create_note）
        replace_file(&tmp, &target).unwrap();
        assert!(target.exists());
        assert!(!tmp.exists());
        assert_eq!(read_file(&target).unwrap(), "第一版");

        // 目标已存在：覆盖旧文件（Windows 覆盖语义路径）
        write_tmp_fsync(&tmp, "第二版").unwrap();
        replace_file(&tmp, &target).unwrap();
        assert!(target.exists());
        assert!(!tmp.exists());
        assert_eq!(read_file(&target).unwrap(), "第二版");
    }

    #[test]
    fn file_hash_hex_none_when_missing() {
        let dir = tempfile::tempdir().unwrap();
        let missing = dir.path().join("ghost.md");
        assert_eq!(file_hash_hex(&missing).unwrap(), None);
    }

    #[test]
    fn path_helpers_use_notes_dir() {
        let dir = Path::new("D:/lib/notes");
        assert_eq!(
            note_file_path(dir, "abc"),
            PathBuf::from("D:/lib/notes/abc.md")
        );
        assert_eq!(
            tmp_file_path(dir, "abc"),
            PathBuf::from("D:/lib/notes/abc.md.tmp")
        );
    }
}
