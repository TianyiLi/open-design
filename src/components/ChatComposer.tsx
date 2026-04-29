import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from "react";
import { useT } from '../i18n';
import type { Dict } from '../i18n/types';
import { projectRawUrl, uploadProjectFiles } from "../providers/registry";
import type { ChatAttachment, ProjectFile } from "../types";
import { Icon } from "./Icon";

type TranslateFn = (key: keyof Dict, vars?: Record<string, string | number>) => string;

interface FileSystemDirectoryHandle {
  name: string;
  entries(): AsyncIterableIterator<[string, FileSystemHandle]>;
}

type FileSystemHandle =
  | { kind: 'file'; name: string; getFile(): Promise<File> }
  | FileSystemDirectoryHandle & { kind: 'directory' };

interface WindowWithDirectoryPicker extends Window {
  showDirectoryPicker?: (options?: { mode?: 'read' }) => Promise<FileSystemDirectoryHandle>;
}

interface RepoTreeFile {
  path: string;
  size: number;
  handle: FileSystemHandle & { kind: 'file' };
}

interface LinkedCodeFolder {
  id: string;
  name: string;
  root: FileSystemDirectoryHandle;
  files: RepoTreeFile[] | null;
  indexing: boolean;
}

interface Props {
  projectId: string | null;
  projectFiles: ProjectFile[];
  streaming: boolean;
  initialDraft?: string;
  // Lazy ensure — the composer calls this before its first upload, so the
  // project folder exists on disk before files land in it. Returns the
  // project id when ready.
  onEnsureProject: () => Promise<string | null>;
  onSend: (prompt: string, attachments: ChatAttachment[]) => void;
  onStop: () => void;
  // Opens the global settings dialog (CLI / model / agent picker). The
  // composer's leading gear icon routes here so users can switch models
  // without leaving the chat.
  onOpenSettings?: () => void;
}

// Imperative handle so ancestors (e.g. example chips in ChatPane) can
// push text into the composer without owning its draft state.
export interface ChatComposerHandle {
  setDraft: (text: string) => void;
  focus: () => void;
}

/**
 * The chat composer: textarea + paste/drop/attach buttons + @-mention
 * picker. Attachments are uploaded into the active project's folder so
 * the agent can reference them by relative path on its next turn.
 *
 * `@` typed at a word boundary opens a popover listing project files.
 * Selecting one inserts `@<path>` into the prompt and stages it as an
 * attachment so the daemon also includes it explicitly.
 */
export const ChatComposer = forwardRef<ChatComposerHandle, Props>(
  function ChatComposer(
    {
      projectId,
      projectFiles,
      streaming,
      initialDraft,
      onEnsureProject,
      onSend,
      onStop,
      onOpenSettings,
    },
    ref
  ) {
    const t = useT();
    const [draft, setDraft] = useState(initialDraft ?? "");
    const [staged, setStaged] = useState<ChatAttachment[]>([]);
    const [linkedFolders, setLinkedFolders] = useState<LinkedCodeFolder[]>([]);
    const [dragActive, setDragActive] = useState(false);
    const [mention, setMention] = useState<{
      q: string;
      cursor: number;
    } | null>(null);
    const [uploading, setUploading] = useState(false);
    const [importOpen, setImportOpen] = useState(false);
    const fileInputRef = useRef<HTMLInputElement | null>(null);
    const textareaRef = useRef<HTMLTextAreaElement | null>(null);
    const importMenuRef = useRef<HTMLDivElement | null>(null);
    const importTriggerRef = useRef<HTMLButtonElement | null>(null);
    // initialDraft is only honored on the first non-empty value the parent
    // hands us. After we seed once, the composer is fully under user control
    // — re-renders that pass the same prompt back must not reseed. If the
    // initial useState above already consumed a non-empty initialDraft we
    // mark it seeded immediately, so an early clear by the user (typing or
    // backspace before the parent stops passing initialDraft) does not get
    // overwritten by the effect.
    const seededRef = useRef(Boolean(initialDraft));

    useEffect(() => {
      if (seededRef.current) return;
      if (initialDraft && initialDraft !== draft) {
        setDraft(initialDraft);
        seededRef.current = true;
      } else if (initialDraft === undefined) {
        seededRef.current = true;
      }
    }, [initialDraft, draft]);

    useEffect(() => {
      if (!importOpen) return;
      function onPointer(e: MouseEvent) {
        const target = e.target as Node;
        if (importMenuRef.current?.contains(target)) return;
        if (importTriggerRef.current?.contains(target)) return;
        setImportOpen(false);
      }
      function onKey(e: KeyboardEvent) {
        if (e.key === "Escape") setImportOpen(false);
      }
      document.addEventListener("mousedown", onPointer);
      document.addEventListener("keydown", onKey);
      return () => {
        document.removeEventListener("mousedown", onPointer);
        document.removeEventListener("keydown", onKey);
      };
    }, [importOpen]);

    useImperativeHandle(
      ref,
      () => ({
        setDraft: (text: string) => {
          setDraft(text);
          seededRef.current = true;
          requestAnimationFrame(() => {
            const ta = textareaRef.current;
            if (!ta) return;
            ta.focus();
            const pos = text.length;
            ta.setSelectionRange(pos, pos);
          });
        },
        focus: () => {
          textareaRef.current?.focus();
        },
      }),
      []
    );

    function reset() {
      setDraft("");
      setStaged([]);
      setMention(null);
    }

    async function ensureProject(): Promise<string | null> {
      if (projectId) return projectId;
      return onEnsureProject();
    }

    async function uploadFiles(files: File[]) {
      if (files.length === 0) return;
      const id = await ensureProject();
      if (!id) return;
      setUploading(true);
      try {
        const attachments = await uploadProjectFilesInBatches(id, files);
        setStaged((s) => [...s, ...attachments]);
      } finally {
        setUploading(false);
      }
    }

    async function importCodeFolder() {
      const picker = (window as WindowWithDirectoryPicker).showDirectoryPicker;
      if (!picker) {
        alert(t('chat.importFolderUnsupported'));
        return;
      }
      setImportOpen(false);
      try {
        const root = await picker.call(window, { mode: 'read' });
        const folderId = `${Date.now().toString(36)}-${Math.random()
          .toString(36)
          .slice(2, 8)}`;
        setLinkedFolders((folders) => [
          ...folders,
          { id: folderId, name: root.name, root, files: null, indexing: true },
        ]);
        void collectRepoTree(root).then((files) => {
          setLinkedFolders((folders) =>
            folders.map((folder) =>
              folder.id === folderId
                ? { ...folder, files, indexing: false }
                : folder,
            ),
          );
        });
      } catch (err) {
        if (isAbortError(err)) return;
        alert(t('chat.importFolderFailed'));
      }
    }

    function handlePaste(e: React.ClipboardEvent<HTMLTextAreaElement>) {
      const items = Array.from(e.clipboardData?.items ?? []);
      const files: File[] = [];
      for (const item of items) {
        if (item.kind === "file") {
          const f = item.getAsFile();
          if (f) files.push(f);
        }
      }
      if (files.length > 0) {
        e.preventDefault();
        void uploadFiles(files);
      }
    }

    function handleDrop(e: React.DragEvent<HTMLDivElement>) {
      e.preventDefault();
      setDragActive(false);
      const files = Array.from(e.dataTransfer.files ?? []);
      if (files.length > 0) void uploadFiles(files);
    }

    function handleChange(e: React.ChangeEvent<HTMLTextAreaElement>) {
      const value = e.target.value;
      const cursor = e.target.selectionStart;
      setDraft(value);
      // Detect a fresh @ at start or after whitespace; capture the typed
      // query up to the cursor.
      const before = value.slice(0, cursor);
      const m = /(^|\s)@([^\s@]*)$/.exec(before);
      if (m) setMention({ q: m[2] ?? "", cursor });
      else setMention(null);
    }

    function insertMention(filePath: string) {
      if (!mention) return;
      const ta = textareaRef.current;
      if (!ta) return;
      const cursor = mention.cursor;
      const before = draft.slice(0, cursor);
      const after = draft.slice(cursor);
      const replaced = before.replace(/@([^\s@]*)$/, `@${filePath} `);
      const next = replaced + after;
      setDraft(next);
      setMention(null);
      if (!staged.some((s) => s.path === filePath)) {
        setStaged((s) => [
          ...s,
          {
            path: filePath,
            name: filePath.split("/").pop() || filePath,
            kind: looksLikeImage(filePath) ? "image" : "file",
          },
        ]);
      }
      requestAnimationFrame(() => {
        ta.focus();
        const pos = replaced.length;
        ta.setSelectionRange(pos, pos);
      });
    }

    function removeStaged(p: string) {
      setStaged((s) => s.filter((a) => a.path !== p));
    }

    function removeLinkedFolder(id: string) {
      setLinkedFolders((folders) => folders.filter((folder) => folder.id !== id));
    }

    async function submit() {
      const prompt = draft.trim();
      if (!prompt || streaming || uploading) return;
      const id = await ensureProject();
      if (!id) return;
      setUploading(true);
      try {
        const folderAttachments = await materializeLinkedFolders(id, prompt, linkedFolders);
        const folderChips = linkedFolders.map((folder): ChatAttachment => ({
          path: `linked-folder:${folder.id}`,
          name: folder.name,
          kind: 'folder',
          sendToAgent: false,
        }));
        onSend(prompt, [...staged, ...folderChips, ...folderAttachments]);
        reset();
      } finally {
        setUploading(false);
      }
    }

    // The @-picker treats the project listing as path-shaped (path + size).
    // ProjectFile.path is optional, so fall back to .name for the legacy
    // flat shape — both ChatComposer and the old code paths see the same
    // entries.
    const filteredFiles = mention
      ? projectFiles
          .filter((f) => f.type === undefined || f.type === "file")
          .filter((f) => {
            const key = f.path ?? f.name;
            return key.toLowerCase().includes(mention.q.toLowerCase());
          })
          .slice(0, 12)
      : [];

    return (
      <div
        className={`composer${dragActive ? " drag-active" : ""}`}
        onDragOver={(e) => {
          e.preventDefault();
          setDragActive(true);
        }}
        onDragLeave={() => setDragActive(false)}
        onDrop={handleDrop}
      >
        <div className="composer-shell">
          {staged.length > 0 || linkedFolders.length > 0 ? (
            <StagedAttachments
              attachments={staged}
              linkedFolders={linkedFolders}
              projectId={projectId}
              onRemove={removeStaged}
              onRemoveFolder={removeLinkedFolder}
              t={t}
            />
          ) : null}
          <div className="composer-input-wrap">
            <textarea
              ref={textareaRef}
              value={draft}
              placeholder={t('chat.composerPlaceholder')}
              onChange={handleChange}
              onPaste={handlePaste}
              onKeyDown={(e) => {
                if (mention && e.key === "Escape") {
                  setMention(null);
                  return;
                }
                if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                  e.preventDefault();
                  void submit();
                }
              }}
            />
            {mention && filteredFiles.length > 0 ? (
              <MentionPopover files={filteredFiles} onPick={insertMention} />
            ) : null}
          </div>
          <div className="composer-row">
            <input
              ref={fileInputRef}
              type="file"
              multiple
              style={{ display: "none" }}
              onChange={(e) => {
                const files = Array.from(e.target.files ?? []);
                void uploadFiles(files);
                e.target.value = "";
              }}
            />
            <button
              className="icon-btn"
              onClick={() => onOpenSettings?.()}
              title={t('chat.cliSettingsTitle')}
              aria-label={t('chat.cliSettingsAria')}
              disabled={!onOpenSettings}
            >
              <Icon name="sliders" size={15} />
            </button>
            <button
              className="icon-btn"
              onClick={() => fileInputRef.current?.click()}
              title={t('chat.attachTitle')}
              disabled={uploading}
              aria-label={t('chat.attachAria')}
            >
              {uploading ? (
                <Icon name="spinner" size={15} />
              ) : (
                <Icon name="attach" size={15} />
              )}
            </button>
            <span className="composer-icon-divider" aria-hidden />
            <div className="composer-import-wrap">
              <button
                ref={importTriggerRef}
                type="button"
                className="composer-import"
                onClick={() => setImportOpen((v) => !v)}
                aria-haspopup="menu"
                aria-expanded={importOpen}
                title={t('chat.importTitle')}
              >
                <Icon name="import" size={13} />
                <span>{t('chat.importLabel')}</span>
                <Icon name="chevron-down" size={12} />
              </button>
              {importOpen ? (
                <div
                  ref={importMenuRef}
                  className="composer-import-menu"
                  role="menu"
                >
                  <ImportItem icon="upload" label={t('chat.importFig')} t={t} />
                  <ImportItem icon="link" label={t('chat.importGitHub')} t={t} />
                  <ImportItem icon="grid" label={t('chat.importWeb')} t={t} />
                  <ImportItem
                    icon="folder"
                    label={uploading ? t('chat.importFolderLoading') : t('chat.importFolder')}
                    t={t}
                    onClick={() => void importCodeFolder()}
                    disabled={false}
                  />
                  <ImportItem
                    icon="sparkles"
                    label={t('chat.importSkills')}
                    t={t}
                  />
                  <ImportItem icon="file" label={t('chat.importProject')} t={t} />
                </div>
              ) : null}
            </div>
            <span className="composer-spacer" />
            {streaming ? (
              <button
                type="button"
                className="composer-send stop"
                onClick={onStop}
              >
                <Icon name="stop" size={13} />
                <span>{t('chat.stop')}</span>
              </button>
            ) : (
              <button
                type="button"
                className="composer-send"
                onClick={() => void submit()}
                disabled={!draft.trim() || uploading}
              >
                <Icon name={uploading ? "spinner" : "send"} size={13} />
                <span>{t('chat.send')}</span>
              </button>
            )}
          </div>
        </div>
        <span className="composer-hint">{t('chat.composerHint')}</span>
      </div>
    );
  }
);

function StagedAttachments({
  attachments,
  linkedFolders,
  projectId,
  onRemove,
  onRemoveFolder,
  t,
}: {
  attachments: ChatAttachment[];
  linkedFolders: LinkedCodeFolder[];
  projectId: string | null;
  onRemove: (path: string) => void;
  onRemoveFolder: (id: string) => void;
  t: TranslateFn;
}) {
  return (
    <div className="staged-row">
      {linkedFolders.map((folder) => (
        <div key={folder.id} className="staged-chip staged-file">
          <span className="staged-icon" aria-hidden>
            <Icon name={folder.indexing ? "spinner" : "folder"} size={13} />
          </span>
          <span className="staged-name" title={folder.name}>
            {folder.name}
          </span>
          <button
            className="staged-remove"
            onClick={() => onRemoveFolder(folder.id)}
            title={t('common.delete')}
            aria-label={t('chat.removeAria', { name: folder.name })}
          >
            <Icon name="close" size={11} />
          </button>
        </div>
      ))}
      {attachments.map((a) => (
        <div key={a.path} className={`staged-chip staged-${a.kind}`}>
          {a.kind === "image" && projectId ? (
            <img src={projectRawUrl(projectId, a.path)} alt={a.name} />
          ) : (
            <span className="staged-icon" aria-hidden>
              <Icon name="file" size={13} />
            </span>
          )}
          <span className="staged-name" title={a.path}>
            {a.name}
          </span>
          <button
            className="staged-remove"
            onClick={() => onRemove(a.path)}
            title={t('common.delete')}
            aria-label={t('chat.removeAria', { name: a.name })}
          >
            <Icon name="close" size={11} />
          </button>
        </div>
      ))}
    </div>
  );
}

function ImportItem({
  icon,
  label,
  t,
  onClick,
  disabled = true,
}: {
  icon: "upload" | "link" | "grid" | "folder" | "sparkles" | "file";
  label: string;
  t: TranslateFn;
  onClick?: () => void;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      className="composer-import-item"
      role="menuitem"
      tabIndex={-1}
      disabled={disabled}
      title={disabled ? t('chat.importComingSoon') : label}
      onClick={(e) => {
        e.preventDefault();
        onClick?.();
      }}
    >
      <span className="ico" aria-hidden>
        <Icon name={icon} size={14} />
      </span>
      <span className="composer-import-item-label">{label}</span>
      {disabled ? (
        <span className="composer-import-item-soon">{t('chat.importSoon')}</span>
      ) : null}
    </button>
  );
}

function MentionPopover({
  files,
  onPick,
}: {
  files: ProjectFile[];
  onPick: (path: string) => void;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (ref.current) ref.current.scrollTop = 0;
  }, [files]);
  return (
    <div className="mention-popover" ref={ref}>
      {files.map((f) => {
        const key = f.path ?? f.name;
        return (
          <button
            key={key}
            className="mention-item"
            onClick={() => onPick(key)}
          >
            <code>{key}</code>
            {f.size != null ? (
              <span className="mention-meta">{prettySize(f.size)}</span>
            ) : null}
          </button>
        );
      })}
    </div>
  );
}

function looksLikeImage(name: string): boolean {
  return /\.(png|jpe?g|gif|webp|svg|avif|bmp)$/i.test(name);
}

const UPLOAD_BATCH_SIZE = 12;
const MAX_CODE_FOLDER_ATTACHMENTS = 12;
const MAX_REPO_TREE_FILES = 2000;
const MAX_CODE_FILE_BYTES = 512 * 1024;
const SKIP_DIRS = new Set([
  '.git',
  '.next',
  '.nuxt',
  '.turbo',
  '.vercel',
  'build',
  'coverage',
  'dist',
  'node_modules',
]);
const CODE_FILE_RE =
  /\.(astro|c|cc|cpp|cs|css|csv|go|h|hpp|html?|java|js|jsx|json|jsonc|less|md|mdx|mjs|mts|php|py|rb|rs|sass|scss|sh|sql|svelte|swift|toml|ts|tsx|txt|vue|xml|ya?ml)$/i;
const CODE_BASENAMES = new Set([
  '.env.example',
  '.gitignore',
  'Dockerfile',
  'Gemfile',
  'Makefile',
  'Procfile',
]);
const IMPORTANT_CODE_FILES = new Set([
  'app.tsx',
  'index.html',
  'main.tsx',
  'package.json',
  'readme.md',
  'vite.config.ts',
]);

async function uploadProjectFilesInBatches(
  projectId: string,
  files: File[],
): Promise<ChatAttachment[]> {
  const out: ChatAttachment[] = [];
  for (let i = 0; i < files.length; i += UPLOAD_BATCH_SIZE) {
    out.push(
      ...(await uploadProjectFiles(projectId, files.slice(i, i + UPLOAD_BATCH_SIZE))).map(
        (attachment) => ({ ...attachment, hidden: true }),
      ),
    );
  }
  return out;
}

async function collectRepoTree(
  root: FileSystemDirectoryHandle,
): Promise<RepoTreeFile[]> {
  const out: RepoTreeFile[] = [];
  await collectFromDirectory(root, '', out);
  return out;
}

async function collectFromDirectory(
  dir: FileSystemDirectoryHandle,
  prefix: string,
  out: RepoTreeFile[],
): Promise<void> {
  if (out.length >= MAX_REPO_TREE_FILES) return;
  for await (const [name, handle] of dir.entries()) {
    if (out.length >= MAX_REPO_TREE_FILES) return;
    if (handle.kind === 'directory') {
      if (SKIP_DIRS.has(name) || name.startsWith('.')) continue;
      await collectFromDirectory(handle, joinRepoPath(prefix, name), out);
      continue;
    }
    if (!shouldImportCodeFile(name)) continue;
    const file = await handle.getFile();
    if (file.size > MAX_CODE_FILE_BYTES) continue;
    out.push({ path: joinRepoPath(prefix, name), size: file.size, handle });
  }
}

async function materializeLinkedFolders(
  projectId: string,
  prompt: string,
  folders: LinkedCodeFolder[],
): Promise<ChatAttachment[]> {
  if (folders.length === 0) return [];
  const files: File[] = [];
  for (const folder of folders) {
    const tree = folder.files ?? (await collectRepoTree(folder.root));
    if (tree.length === 0) continue;
    files.push(makeRepoTreeManifest(folder.name, tree));
    const selected = selectRelevantRepoFiles(prompt, tree);
    for (const entry of selected) {
      const file = await entry.handle.getFile();
      files.push(
        new File([file], flattenFolderPath(`${folder.name}/${entry.path}`), {
          type: file.type,
          lastModified: file.lastModified,
        }),
      );
    }
  }
  return uploadProjectFilesInBatches(projectId, files);
}

function selectRelevantRepoFiles(prompt: string, tree: RepoTreeFile[]): RepoTreeFile[] {
  const terms = new Set(
    prompt
      .toLowerCase()
      .split(/[^a-z0-9._-]+/i)
      .filter((term) => term.length >= 3),
  );
  return [...tree]
    .map((entry) => ({ entry, score: scoreRepoFile(entry.path, terms) }))
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score || a.entry.path.localeCompare(b.entry.path))
    .slice(0, MAX_CODE_FOLDER_ATTACHMENTS)
    .map((item) => item.entry);
}

function scoreRepoFile(path: string, terms: Set<string>): number {
  const lower = path.toLowerCase();
  let score = 0;
  for (const term of terms) {
    if (lower.includes(term)) score += term.length;
  }
  const name = lower.split('/').pop() ?? lower;
  if (IMPORTANT_CODE_FILES.has(name)) score += 20;
  if (lower.includes('/src/')) score += 4;
  if (/\.(tsx|ts|jsx|js|css|scss)$/i.test(lower)) score += 2;
  return score;
}

function makeRepoTreeManifest(folderName: string, tree: RepoTreeFile[]): File {
  const lines = [
    `Linked code folder: ${folderName}`,
    `Files indexed: ${tree.length}`,
    '',
    ...tree.map((entry) => `${entry.path}\t${prettySize(entry.size)}`),
  ];
  return new File([lines.join('\n')], flattenFolderPath(`${folderName}/repo-tree.txt`), {
    type: 'text/plain',
  });
}

function joinRepoPath(prefix: string, name: string): string {
  return prefix ? `${prefix}/${name}` : name;
}

function shouldImportCodeFile(name: string): boolean {
  return CODE_FILE_RE.test(name) || CODE_BASENAMES.has(name);
}

function flattenFolderPath(path: string): string {
  return path
    .split('/')
    .filter(Boolean)
    .join('__')
    .replace(/[^A-Za-z0-9._-]/g, '_');
}

function isAbortError(err: unknown): boolean {
  return err instanceof DOMException && err.name === 'AbortError';
}

function prettySize(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)}MB`;
}
