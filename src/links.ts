import { App, FuzzySuggestModal, Modal, Notice, setIcon, TFile, type FuzzyMatch } from 'obsidian';
import type TrackBearPlugin from '../main';
import type { Project } from './types';

// ---------- resolving a note's link ----------

export type LinkStatus =
  | { state: 'ok'; project: Project; inactive: boolean }
  | { state: 'empty' }
  | { state: 'not-found'; value: string }
  | { state: 'ambiguous'; value: string; matches: Project[] }
  | { state: 'not-loaded'; value: string };

const INACTIVE = new Set(['finished', 'abandoned']);

/** Matches a property value (project ID or title, case-insensitive) against projects. */
export function resolveLink(value: string, projects: Project[] | null): LinkStatus {
  const v = value.replace(/^#/, '').trim();
  if(!v) return { state: 'empty' };
  if(!projects) return { state: 'not-loaded', value: v };
  let matches: Project[];
  if(/^\d+$/.test(v)) {
    matches = projects.filter(p => p.id === Number(v));
    // a project could also be titled with digits only
    if(matches.length === 0) matches = projects.filter(p => p.title.trim() === v);
  } else {
    const lower = v.toLowerCase();
    matches = projects.filter(p => p.title.trim().toLowerCase() === lower);
  }
  if(matches.length === 0) return { state: 'not-found', value: v };
  if(matches.length > 1) return { state: 'ambiguous', value: v, matches };
  return { state: 'ok', project: matches[0], inactive: INACTIVE.has(matches[0].phase) };
}

/** What to write in the property for a project: its title, or its ID if the title isn't unique. */
export function linkValueFor(project: Project, projects: Project[]): string | number {
  const lower = project.title.trim().toLowerCase();
  const dupes = projects.filter(p => p.title.trim().toLowerCase() === lower).length;
  return dupes > 1 || /^\d+$/.test(project.title.trim()) ? project.id : project.title;
}

export function describeStatus(s: LinkStatus): string {
  switch(s.state) {
    case 'ok': return s.inactive ? `Linked to ${s.project.title} (${s.project.phase})` : `Linked to ${s.project.title}`;
    case 'empty': return 'No project chosen';
    case 'not-found': return `No TrackBear project matches "${s.value}"`;
    case 'ambiguous': return `"${s.value}" matches ${s.matches.length} projects. Use the project ID instead.`;
    case 'not-loaded': return 'Projects not loaded yet';
  }
}

// ---------- reading and writing the property ----------

export class NoteLinks {
  /** files whose frontmatter had the project property last time we looked */
  private hadProperty = new Map<string, boolean>();

  constructor(private plugin: TrackBearPlugin) {}
  private get app(): App { return this.plugin.app; }
  private get prop() { return this.plugin.settings.projectProperty; }

  /** undefined = property absent; '' = present but empty. */
  rawValue(file: TFile): string | undefined {
    const fm = this.app.metadataCache.getFileCache(file)?.frontmatter;
    if(!fm || !(this.prop in fm)) return undefined;
    const raw = fm[this.prop];
    const first = Array.isArray(raw) ? raw[0] : raw;
    return first === undefined || first === null ? '' : String(first).trim();
  }

  status(file: TFile): LinkStatus | null {
    const v = this.rawValue(file);
    if(v === undefined) return null;
    return resolveLink(v, this.plugin.data?.projects ?? null);
  }

  async setProject(file: TFile, project: Project) {
    const value = linkValueFor(project, this.plugin.data?.projects ?? [project]);
    await this.app.fileManager.processFrontMatter(file, fm => { fm[this.prop] = value; });
    this.hadProperty.set(file.path, true);
  }

  // ----- default value when the property is added -----

  /** Record which notes already have the property, so later additions can be detected. */
  snapshot() {
    this.hadProperty.clear();
    for(const f of this.app.vault.getMarkdownFiles()) this.hadProperty.set(f.path, this.rawValue(f) !== undefined);
  }

  onRename(oldPath: string, newPath: string) {
    const had = this.hadProperty.get(oldPath);
    this.hadProperty.delete(oldPath);
    if(had !== undefined) this.hadProperty.set(newPath, had);
  }

  /**
   * Called when a note's metadata changes. If the project property was just
   * added and left empty, fill in the default project. Clearing an existing
   * value is left alone, so you can type a different one.
   */
  async onMetadataChanged(file: TFile) {
    const value = this.rawValue(file);
    const had = this.hadProperty.get(file.path) ?? false;
    this.hadProperty.set(file.path, value !== undefined);
    if(value !== '' || had) return;

    const def = this.defaultProject();
    if(!def) return;
    await this.setProject(file, def);
    new Notice(`TrackBear: linked ${file.basename} to ${def.title}.`);
  }

  defaultProject(): Project | null {
    const id = this.plugin.settings.defaultProjectId;
    if(id === null) return null;
    return this.plugin.data?.projects.find(p => p.id === id) ?? null;
  }
}

// ---------- project picker ----------

export class ProjectPicker extends FuzzySuggestModal<Project> {
  constructor(app: App, private projects: Project[], private onPick: (p: Project) => void | Promise<void>,
    placeholder = 'Choose a TrackBear project', private firstId: number | null = null) {
    super(app);
    this.setPlaceholder(placeholder);
  }
  getItems(): Project[] {
    // the default project (if any) first, then active, starred, alphabetical
    return [...this.projects].sort((a, b) =>
      Number(b.id === this.firstId) - Number(a.id === this.firstId) ||
      Number(INACTIVE.has(a.phase)) - Number(INACTIVE.has(b.phase)) ||
      Number(b.starred) - Number(a.starred) || a.title.localeCompare(b.title));
  }
  getItemText(p: Project): string { return p.title; }
  renderSuggestion(m: FuzzyMatch<Project>, el: HTMLElement) {
    super.renderSuggestion(m, el);
    el.createSpan({ cls: 'tb-suggest-meta', text: ` · ${m.item.phase} · #${m.item.id}` });
  }
  onChooseItem(p: Project) { void this.onPick(p); }
}

// ---------- vault-wide check ----------

export class LinkCheckModal extends Modal {
  constructor(app: App, private plugin: TrackBearPlugin) { super(app); }

  async onOpen() {
    this.titleEl.setText('TrackBear project links');
    this.modalEl.addClass('tb-check-modal');
    if(!this.plugin.data) {
      this.contentEl.setText('Loading your projects…');
      await this.plugin.refresh();
    }
    this.render();
  }

  onClose() { this.contentEl.empty(); }

  private render() {
    const { contentEl } = this;
    contentEl.empty();
    const projects = this.plugin.data?.projects;
    if(!projects) {
      contentEl.createDiv({ cls: 'tb-error', text: this.plugin.error ?? 'Couldn\'t load your TrackBear projects.' });
      return;
    }

    const rows = this.app.vault.getMarkdownFiles()
      .map(file => ({ file, status: this.plugin.links.status(file) }))
      .filter((r): r is { file: TFile; status: LinkStatus } => r.status !== null);

    const problems = rows.filter(r => r.status.state !== 'ok');
    const ok = rows.filter(r => r.status.state === 'ok');

    const prop = this.plugin.settings.projectProperty;
    const summary = contentEl.createDiv({ cls: 'tb-check-summary' });
    if(rows.length === 0) {
      summary.setText(`No notes have a "${prop}" property yet. Use "Link note to TrackBear project" to add one.`);
      return;
    }
    summary.setText(problems.length
      ? `${problems.length} of ${rows.length} linked notes need attention.`
      : `All ${rows.length} linked notes match a TrackBear project.`);

    const list = contentEl.createDiv({ cls: 'tb-check-list' });
    for(const r of [...problems, ...ok].sort((a, b) =>
      Number(a.status.state === 'ok') - Number(b.status.state === 'ok') || a.file.path.localeCompare(b.file.path))) {
      const row = list.createDiv({ cls: `tb-check-row is-${r.status.state}` });
      const icon = row.createSpan({ cls: 'tb-check-icon' });
      setIcon(icon, r.status.state === 'ok' ? 'check-circle' : 'alert-triangle');
      const main = row.createDiv({ cls: 'tb-check-main' });
      const name = main.createEl('a', { text: r.file.basename, cls: 'tb-check-file' });
      name.onclick = () => { void this.app.workspace.getLeaf(false).openFile(r.file); this.close(); };
      main.createDiv({ cls: 'tb-muted tb-small', text: describeStatus(r.status) });
      const fix = row.createEl('button', { text: r.status.state === 'ok' ? 'Change' : 'Fix' });
      fix.onclick = () => new ProjectPicker(this.app, projects, async p => {
        await this.plugin.links.setProject(r.file, p);
        // metadata cache updates asynchronously; re-render once it has
        window.setTimeout(() => this.render(), 300);
      }).open();
    }
  }
}
