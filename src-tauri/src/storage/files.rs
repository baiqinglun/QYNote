//! 笔记正文文件读写：临时文件（fsync）、Windows 安全替换、sha256 哈希。

use std::fs;
use std::io::{Read, Write};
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

/// 笔记版本说明文件路径：`<notes_dir>/<uuid>.info.md`
pub fn info_file_path(notes_dir: &Path, note_id: &str) -> PathBuf {
    notes_dir.join(format!("{note_id}.info.md"))
}

/// 笔记版本说明临时文件路径：`<notes_dir>/<uuid>.info.md.tmp`
pub fn info_tmp_file_path(notes_dir: &Path, note_id: &str) -> PathBuf {
    notes_dir.join(format!("{note_id}.info.md.tmp"))
}

/// 写入临时文件并 fsync（字节流版本，供笔记正文与资料库二进制文件共用）。
pub fn write_tmp_bytes_fsync(tmp_path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let mut file = fs::File::create(tmp_path)?;
    file.write_all(bytes)?;
    file.flush()?;
    file.sync_all()
}

/// 分块流式复制源文件到临时文件并同时计算 SHA-256（fsync 落盘），
/// 支持任意大小的大文件（无需整文件载入内存）。
pub fn copy_file_to_tmp_fsync_and_sha256(
    source_path: &Path,
    tmp_path: &Path,
) -> std::io::Result<(u64, String)> {
    const CHUNK_SIZE: usize = 256 * 1024;
    let mut reader = fs::File::open(source_path)?;
    let mut writer = fs::File::create(tmp_path)?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; CHUNK_SIZE];
    let mut total: u64 = 0;

    loop {
        let read_len = reader.read(&mut buf)?;
        if read_len == 0 {
            break;
        }
        let slice = &buf[..read_len];
        writer.write_all(slice)?;
        hasher.update(slice);
        total += read_len as u64;
    }

    writer.flush()?;
    writer.sync_all()?;
    Ok((total, format!("{:x}", hasher.finalize())))
}

/// 写入临时文件并 fsync：替换正式文件之前，新内容必须已经持久化。
pub fn write_tmp_fsync(tmp_path: &Path, content: &str) -> std::io::Result<()> {
    write_tmp_bytes_fsync(tmp_path, content.as_bytes())
}

/// 用临时文件替换正式文件。
///
/// 临时文件与目标文件位于同一目录。直接替换可避免删除旧文件后
/// 重命名失败造成目标缺失；失败时保留旧文件供重试或恢复。
pub fn replace_file(tmp_path: &Path, target_path: &Path) -> std::io::Result<()> {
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
    fn failed_replace_preserves_existing_file() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("note.md");
        fs::write(&target, "original").unwrap();
        assert!(replace_file(&dir.path().join("missing.tmp"), &target).is_err());
        assert_eq!(fs::read_to_string(target).unwrap(), "original");
    }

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
        assert_eq!(
            info_file_path(dir, "abc"),
            PathBuf::from("D:/lib/notes/abc.info.md")
        );
        assert_eq!(
            info_tmp_file_path(dir, "abc"),
            PathBuf::from("D:/lib/notes/abc.info.md.tmp")
        );
    }

    #[test]
    fn copy_file_to_tmp_fsync_and_sha256_matches_bytes_and_hash() {
        let dir = tempfile::tempdir().unwrap();
        let src = dir.path().join("big.bin");
        let tmp = dir.path().join("big.bin.tmp");
        let payload = b"QYNote streaming copy payload!".repeat(10_000);
        fs::write(&src, &payload).unwrap();

        let (size, hash) = copy_file_to_tmp_fsync_and_sha256(&src, &tmp).unwrap();
        assert_eq!(size, payload.len() as u64);
        assert_eq!(hash, sha256_hex(&payload));
        assert_eq!(fs::read(&tmp).unwrap(), payload);
    }
}
