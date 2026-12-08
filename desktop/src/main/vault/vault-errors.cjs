/**
 * @module desktop/main/vault/vault-errors
 * @description 金库子系统的稳定错误码与错误工厂；错误码跨 IPC 不改名、不丢失。
 *
 * 输入：模块内常量与 `createVaultError(code, message, detail)`。
 * 输出：冻结的 `VAULT_ERROR_CODES`、`DesktopVaultError` 实例与 `isVaultError()` 判定。
 * 副作用：无；本模块不触碰磁盘、不注册任何句柄。
 * 边界：错误码只表达「可观测失败」，不得用成功形状伪装降级结果；
 * `COMMIT_OUTCOME_UNKNOWN` 专用于替换指针后回读失败，调用方必须停写，不得改报「旧版未改」。
 */

'use strict';

/** 稳定错误码；新增只追加，不改既有语义。 */
const VAULT_ERROR_CODES = Object.freeze({
    INVALID_ARGUMENT: 'invalid-argument',
    INVALID_JSON_VALUE: 'invalid-json-value',

    LAYOUT_REJECTED_NOT_DIRECTORY: 'layout-rejected-not-directory',
    LAYOUT_REJECTED_REPARSE_POINT: 'layout-rejected-reparse-point',
    LAYOUT_REJECTED_APP_DIRECTORY: 'layout-rejected-app-directory',
    LAYOUT_REJECTED_CLOUD_SYNC: 'layout-rejected-cloud-sync',
    LAYOUT_REJECTED_UNSUPPORTED_VOLUME: 'layout-rejected-unsupported-volume',
    LAYOUT_REJECTED_LEGACY: 'layout-rejected-legacy',
    LAYOUT_REJECTED_NON_EMPTY_UNKNOWN: 'layout-rejected-non-empty-unknown',
    LAYOUT_REJECTED_POINTER_LOST: 'layout-rejected-pointer-lost',

    PATH_ESCAPED_VAULT: 'path-escaped-vault',
    PATH_ALIAS: 'path-alias',
    PATH_NOT_REGULAR_FILE: 'path-not-regular-file',

    VAULT_LOCKED: 'vault-locked',
    VAULT_STALE_LOCK: 'vault-stale-lock',
    VAULT_FAULT: 'vault-fault',
    VAULT_NOT_INITIALIZED: 'vault-not-initialized',
    HALTED_WRITES: 'halted-writes',

    REVISION_CONFLICT: 'revision-conflict',
    POINTER_CHANGED_EXTERNALLY: 'pointer-changed-externally',
    STAGING_FAILED: 'staging-failed',
    WRITE_VERIFY_FAILED: 'write-verify-failed',
    OBJECT_CONFLICT: 'object-conflict',
    OBJECT_PUBLISH_FAILED: 'object-publish-failed',
    MANIFEST_PUBLISH_FAILED: 'manifest-publish-failed',
    POINTER_BACKUP_FAILED: 'pointer-backup-failed',
    POINTER_REPLACE_FAILED: 'pointer-replace-failed',
    COMMIT_OUTCOME_UNKNOWN: 'commit-outcome-unknown',
    REFERENCE_BROKEN: 'reference-broken',
    POINTER_MISSING: 'pointer-missing',
    POINTER_CORRUPT: 'pointer-corrupt',
    MANIFEST_MISSING: 'manifest-missing',
    MANIFEST_CORRUPT: 'manifest-corrupt',
    UNSUPPORTED_SCHEMA: 'unsupported-schema',

    RECORD_NOT_FOUND: 'record-not-found',
    VERSION_MISMATCH: 'version-mismatch',
    STATUS_NOT_ACTIVE: 'status-not-active',
    READ_RANGE_INVALID: 'read-range-invalid',
    SOURCE_OBJECT_MISSING: 'source-object-missing',

    SOURCE_NOT_FOUND: 'source-not-found',
    SOURCE_TOO_LARGE: 'source-too-large',
    SOURCE_CHANGED: 'source-changed',
    HASH_FAILED: 'hash-failed',
    PARSE_REQUIRED: 'parse-required',
    PARSE_FAILED: 'parse-failed',
    SLOT_CONFLICT: 'slot-conflict',
    OLD_COPY_UNAVAILABLE: 'old-copy-unavailable',
    CONFIRMATION_UNKNOWN: 'confirmation-unknown',
    CONFIRMATION_STALE: 'confirmation-stale',
    OPEN_FAILED: 'open-failed',
    BACKUP_TEST_MARKER: 'backup-test-marker',
    BACKUP_DESTINATION_REJECTED: 'backup-destination-rejected',
    BACKUP_STAGING_FAILED: 'backup-staging-failed',
    BACKUP_VERIFY_FAILED: 'backup-verify-failed',
    BACKUP_PACKAGE_MISSING: 'backup-package-missing',
    BACKUP_PACKAGE_CORRUPT: 'backup-package-corrupt',
    BACKUP_PACKAGE_CHANGED: 'backup-package-changed',
    BACKUP_VERSION_UNSUPPORTED: 'backup-version-unsupported',
    BACKUP_PATH_INVALID: 'backup-path-invalid',
    BACKUP_DUPLICATE_ENTRY: 'backup-duplicate-entry',
    BACKUP_CLOSURE_INCOMPLETE: 'backup-closure-incomplete',
    BACKUP_PREVIEW_STALE: 'backup-preview-stale',
    BACKUP_MODE_INVALID: 'backup-mode-invalid',
    BACKUP_FAULT_STATE: 'backup-fault-state',
});

/**
 * @param {string} code `VAULT_ERROR_CODES` 中的稳定码。
 * @param {string} message 可展示文案。
 * @param {Object} [detail] 供审计与日志使用的结构化补充，不进 UI。
 * @returns {Error} 带 `code` 与可选 `detail` 的 `DesktopVaultError`。
 */
function createVaultError(code, message, detail) {
    const error = new Error(message);
    error.name = 'DesktopVaultError';
    error.code = code;
    if (detail !== undefined) error.detail = detail;
    return error;
}

/**
 * @param {unknown} error 待判定值。
 * @returns {boolean} 是否为本子系统产生的错误。
 */
function isVaultError(error) {
    return Boolean(error) && error.name === 'DesktopVaultError' && typeof error.code === 'string';
}

module.exports = {
    VAULT_ERROR_CODES,
    createVaultError,
    isVaultError,
};
