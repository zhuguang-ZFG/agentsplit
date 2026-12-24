import { normalizeSettings } from './settings.js';
import { normalizeSnippets, MAX_SNIPPETS } from './snippets.js';
import { normalizeTemplateLayout } from './templates.js';

export const CONFIG_EXPORT_VERSION = 1;
export const MAX_IMPORT_TEMPLATES = 50;
export const MAX_IMPORT_TEMPLATE_PANES = 32;

function backupError(message, code = 'INVALID_CONFIG_IMPORT') {
  const err = new Error(message);
  err.status = 400;
  err.code = code;
  return err;
}

function normalizeExportSettings(raw) {
  const settings = normalizeSettings(raw);
  // Webhook URLs frequently embed bearer tokens (Slack/Feishu/DingTalk), so
  // they are never written into exported backups.
  const hadWebhookUrl = Boolean(settings.webhookUrl);
  return {
    settings: { ...settings, webhookUrl: '' },
    redacted: hadWebhookUrl ? ['settings.webhookUrl'] : [],
  };
}

export function buildConfigExport({ settings, snippets = [], templates = [], now = Date.now() } = {}) {
  const { settings: exportedSettings, redacted } = normalizeExportSettings(settings);
  return {
    app: 'AgentSplit',
    version: CONFIG_EXPORT_VERSION,
    exportedAt: new Date(now).toISOString(),
    redacted,
    settings: exportedSettings,
    snippets: normalizeSnippets(snippets),
    templates: Array.isArray(templates) ? templates : [],
  };
}

function normalizeTemplateName(name) {
  const value = String(name ?? '').trim().replace(/\s+/g, ' ');
  if (!value) return '';
  if (value.length > 60) return '';
  if (/[\x00-\x1f\x7f]/.test(value)) return '';
  return value;
}

function normalizeImportedTemplate(raw, index, now) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const name = normalizeTemplateName(raw.name);
  if (!name) return null;
  let layout;
  try {
    layout = normalizeTemplateLayout(raw.layout, { maxPanes: MAX_IMPORT_TEMPLATE_PANES });
  } catch {
    return null;
  }
  const rawId = typeof raw.id === 'string' ? raw.id.trim() : '';
  const id = /^[A-Za-z0-9._-]{1,80}$/.test(rawId) ? rawId : `tpl_import_${now.toString(36)}_${index}`;
  const createdAt = Number.isFinite(Number(raw.createdAt)) && Number(raw.createdAt) > 0 ? Number(raw.createdAt) : now;
  const updatedAt = Number.isFinite(Number(raw.updatedAt)) && Number(raw.updatedAt) > 0 ? Number(raw.updatedAt) : createdAt;
  return { id, name, layout, createdAt, updatedAt };
}

/**
 * Validate an exported backup payload before writing anything. Invalid
 * snippets/templates are skipped and counted so partial imports stay safe.
 */
export function parseConfigImport(raw, { now = Date.now() } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw backupError('导入内容必须是 JSON 对象');
  }
  if (raw.app && raw.app !== 'AgentSplit') {
    throw backupError('这不是 AgentSplit 的配置文件', 'UNSUPPORTED_CONFIG_APP');
  }
  if (raw.version !== undefined && raw.version !== CONFIG_EXPORT_VERSION) {
    throw backupError(`不支持的配置文件版本：${raw.version}`, 'UNSUPPORTED_CONFIG_VERSION');
  }
  const hasSettings = raw.settings && typeof raw.settings === 'object' && !Array.isArray(raw.settings);
  const hasSnippets = Array.isArray(raw.snippets);
  const hasTemplates = Array.isArray(raw.templates);
  if (!hasSettings && !hasSnippets && !hasTemplates) {
    throw backupError('导入内容中没有 settings / snippets / templates');
  }
  let settings = null;
  if (hasSettings) {
    settings = normalizeSettings(raw.settings);
    // Redacted export keeps webhookUrl empty; do not wipe a locally configured
    // webhook when importing someone else's backup unless the imported value is
    // a valid non-empty URL.
    if (!raw.settings.webhookUrl || !settings.webhookUrl) delete settings.webhookUrl;
  }
  let snippets = [];
  let invalidSnippets = 0;
  if (hasSnippets) {
    const normalized = normalizeSnippets(raw.snippets.slice(0, MAX_SNIPPETS));
    snippets = normalized;
    invalidSnippets = Math.max(0, raw.snippets.length - normalized.length);
  }
  let templates = [];
  let invalidTemplates = 0;
  if (hasTemplates) {
    const list = raw.templates.slice(0, MAX_IMPORT_TEMPLATES);
    for (let index = 0; index < list.length; index += 1) {
      const template = normalizeImportedTemplate(list[index], index, now);
      if (template) templates.push(template);
      else invalidTemplates += 1;
    }
  }
  return {
    settings,
    snippets,
    templates,
    hasSettings: Boolean(settings),
    hasSnippets,
    hasTemplates,
    invalidSnippets,
    invalidTemplates,
  };
}
