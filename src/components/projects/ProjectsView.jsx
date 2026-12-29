import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Folder,
  FolderOpen,
  FolderPlus,
  Globe,
  Plus,
  Search,
  Sparkles,
  SquareTerminal,
  Unlink,
  X,
} from 'lucide-react';
import MemoryGraph from './MemoryGraph.jsx';
import NotePanel from './NotePanel.jsx';
import { displayPath } from '../StartPage.jsx';
import { noteKey } from '../../projects/graph.js';

const GLOBAL = 'global';
const plural = (n, word) => `${n} ${word}${n > 1 ? 's' : ''}`;

/** Créer un projet, dans Documents/Terma. */
function CreateForm({ folder, onCreate, onCancel }) {
  const [name, setName] = useState('');
  return (
    <form
      className="projects-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (name.trim()) onCreate(name);
      }}
    >
      <input
        className="note-input"
        value={name}
        placeholder="Nom du projet"
        aria-label="Nom du projet"
        maxLength={80}
        autoFocus
        onChange={(e) => setName(e.target.value)}
      />
      <div className="projects-hint">Un dossier sera créé dans {folder}.</div>
      <div className="projects-row">
        <button className="projects-btn primary" type="submit" disabled={!name.trim()}>
          Créer
        </button>
        <button className="projects-btn" type="button" onClick={onCancel}>
          Annuler
        </button>
      </div>
    </form>
  );
}

/** Confirmer un dossier existant : mémoire déjà là, notes de Claude à reprendre. */
function ConfirmFolder({ info, home, onConfirm, onCancel }) {
  const [importClaude, setImportClaude] = useState(info.claudeNotes > 0);
  return (
    <div className="projects-form">
      <div className="projects-form-title">{info.name}</div>
      <div className="projects-hint">{displayPath(info.path, home)}</div>
      {info.notes > 0 && (
        <div className="note-error">
          Ce dossier contient déjà une mémoire Terma ({plural(info.notes, 'note')}), que Claude lira.
          Continue seulement si tu sais d’où elle vient.
        </div>
      )}
      {info.claudeNotes > 0 && (
        <label className="projects-check">
          <input
            type="checkbox"
            checked={importClaude}
            onChange={(e) => setImportClaude(e.target.checked)}
          />
          Copier ce que Claude a déjà retenu ici ({plural(info.claudeNotes, 'note')})
        </label>
      )}
      <div className="projects-row">
        <button className="projects-btn primary" onClick={() => onConfirm({ importClaude })}>
          Ajouter
        </button>
        <button className="projects-btn" onClick={onCancel}>
          Annuler
        </button>
      </div>
    </div>
  );
}

/**
 * Page Projets (Code Mode) : à gauche la mémoire globale et les projets, au
 * centre la carte des notes, à droite la note ouverte. Recouvre les terminaux,
 * qui continuent de tourner dessous.
 */
export default function ProjectsView({
  theme,
  guardRef, // posé ici : false si une note en cours d'écriture serait perdue
  escapeOff, // un menu ou un panneau est ouvert par-dessus
  onLaunch,
  onOpenTerminal,
  onClose,
  showToast,
}) {
  const api = window.terma.projects;
  const [data, setData] = useState(null); // { projects, globalNotes, projectsDir, home }
  const [scope, setScope] = useState(null); // 'global' ou l'id d'un projet
  const [notes, setNotes] = useState([]);
  const [globalNotes, setGlobalNotes] = useState([]);
  const [open, setOpen] = useState(null); // { name } de la note ouverte ; name null = nouvelle
  const [query, setQuery] = useState('');
  const [form, setForm] = useState(null); // 'create' ou { folder } à confirmer
  const [confirmRemove, setConfirmRemove] = useState(false);
  const rootRef = useRef(null);
  const dirtyRef = useRef(false);
  const setDirty = useCallback((dirty) => {
    dirtyRef.current = dirty;
  }, []);

  /** Résultat d'un appel, ou undefined après avoir affiché l'erreur. */
  const unwrap = useCallback(
    (res) => {
      if (!res || res.error) {
        showToast(res?.error || 'Erreur inconnue.');
        return undefined;
      }
      return res.ok;
    },
    [showToast]
  );

  const refreshList = useCallback(async () => {
    const list = unwrap(await api.list());
    if (list) setData(list);
    return list;
  }, [api, unwrap]);

  const refreshNotes = useCallback(
    async (target) => {
      const [own, all] = await Promise.all([
        api.notes(target),
        target === GLOBAL ? { ok: [] } : api.notes(GLOBAL),
      ]);
      return { own: unwrap(own) || [], all: unwrap(all) || [] };
    },
    [api, unwrap]
  );

  useEffect(() => {
    refreshList().then((list) => {
      if (list) setScope((cur) => cur || list.projects.find((p) => p.exists)?.id || GLOBAL);
    });
  }, [refreshList]);

  const project = data?.projects.find((p) => p.id === scope) || null;
  const readable = scope === GLOBAL || !!project?.exists;

  // notes de la mémoire affichée, puis en direct quand Claude écrit
  useEffect(() => {
    if (!scope || !readable) {
      setNotes([]);
      return undefined;
    }
    let cancelled = false;
    const refresh = async () => {
      const { own, all } = await refreshNotes(scope);
      if (cancelled) return;
      setNotes(own);
      setGlobalNotes(all);
    };
    refresh();
    const off = api.onChanged((msg) => {
      if (msg?.scope !== scope) return;
      refresh();
      refreshList();
    });
    api.watch(scope).then(unwrap);
    return () => {
      cancelled = true;
      off();
      api.unwatch();
    };
  }, [api, scope, readable, refreshNotes, refreshList, unwrap]);

  /** Quitter une note en cours d'écriture perdrait le texte : on prévient d'abord. */
  const leaveNote = useCallback(() => {
    if (!dirtyRef.current) return true;
    showToast('Enregistre ou annule d’abord la note en cours.');
    return false;
  }, [showToast]);

  const openNote = useCallback(
    (name) => {
      if (leaveNote()) setOpen({ name });
    },
    [leaveNote]
  );

  const selectScope = useCallback(
    (next, name) => {
      if (!leaveNote()) return;
      setScope(next);
      setOpen(name ? { name } : null);
      setQuery('');
      setConfirmRemove(false);
    },
    [leaveNote]
  );

  useEffect(() => {
    guardRef.current = leaveNote;
    return () => {
      guardRef.current = null;
    };
  }, [guardRef, leaveNote]);

  // le clavier quitte le terminal recouvert
  useEffect(() => {
    rootRef.current?.focus();
  }, []);

  /** Lien [[…]] suivi : cette mémoire, sinon la globale, sinon une note à écrire. */
  const followLink = useCallback(
    (name) => {
      const key = noteKey(name);
      if (!notes.some((n) => noteKey(n.name) === key) && globalNotes.some((n) => noteKey(n.name) === key)) {
        selectScope(GLOBAL, name);
      } else openNote(name);
    },
    [notes, globalNotes, openNote, selectScope]
  );

  useEffect(() => {
    const onKey = (e) => {
      if (e.key !== 'Escape' || escapeOff) return;
      if (open) {
        if (leaveNote()) setOpen(null);
      } else onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, leaveNote, onClose, escapeOff]);

  const found = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return null;
    return notes.filter((n) => `${n.name} ${n.summary}`.toLowerCase().includes(q));
  }, [notes, query]);
  const matches = useMemo(() => found && new Set(found.map((n) => noteKey(n.name))), [found]);

  /* ------------------------------- actions -------------------------------- */
  const added = async (created) => {
    if (!created) return;
    setForm(null);
    await refreshList();
    selectScope(created.id);
  };
  const pickFolder = async () => {
    const info = unwrap(await api.pick());
    if (!info) return;
    if (info.known) {
      setForm(null);
      selectScope(info.known);
    } else setForm({ folder: info });
  };
  const launch = async (target, action) => {
    if (!leaveNote()) return;
    const opened = unwrap(await api.open(target.id));
    if (opened) action(opened);
  };
  const removeProject = async () => {
    unwrap(await api.remove(scope));
    setConfirmRemove(false);
    const list = await refreshList();
    selectScope(list?.projects[0]?.id || GLOBAL);
  };

  if (!data) return <div className="projects-view" ref={rootRef} tabIndex={-1} />;

  return (
    <div className="projects-view" ref={rootRef} tabIndex={-1}>
      <nav className="projects-side" aria-label="Projets">
        <button
          className={'projects-item' + (scope === GLOBAL ? ' on' : '')}
          onClick={() => selectScope(GLOBAL)}
        >
          <Globe size={14} strokeWidth={1.5} />
          <span className="projects-item-name">Mémoire globale</span>
          <span className="projects-count">{data.globalNotes || ''}</span>
        </button>

        <div className="projects-side-head">
          <span className="start-label">Projets</span>
          <button
            className="icon-btn small"
            title="Nouveau projet"
            aria-label="Nouveau projet"
            onClick={() => setForm('create')}
          >
            <Plus size={14} strokeWidth={1.5} />
          </button>
          <button
            className="icon-btn small"
            title="Ajouter un dossier existant"
            aria-label="Ajouter un dossier existant"
            onClick={pickFolder}
          >
            <FolderPlus size={14} strokeWidth={1.5} />
          </button>
        </div>

        {form === 'create' && (
          <CreateForm
            folder={displayPath(data.projectsDir, data.home)}
            onCreate={async (name) => added(unwrap(await api.create(name)))}
            onCancel={() => setForm(null)}
          />
        )}
        {form?.folder && (
          <ConfirmFolder
            key={form.folder.path}
            info={form.folder}
            home={data.home}
            onConfirm={async (options) => added(unwrap(await api.confirmPick(options)))}
            onCancel={() => setForm(null)}
          />
        )}

        <div className="projects-list">
          {data.projects.map((p) => (
            <div key={p.id} className={'projects-item' + (scope === p.id ? ' on' : '')}>
              <button className="projects-item-open" title={p.path} onClick={() => selectScope(p.id)}>
                <Folder size={14} strokeWidth={1.5} />
                <span className={'projects-item-name' + (p.exists ? '' : ' missing')}>{p.name}</span>
              </button>
              <span className="projects-count">{p.notes || ''}</span>
              {p.exists && (
                <button
                  className="icon-btn small projects-item-launch"
                  title="Lancer Claude dans ce projet"
                  aria-label={`Lancer Claude dans ${p.name}`}
                  onClick={() => launch(p, onLaunch)}
                >
                  <Sparkles size={13} strokeWidth={1.5} />
                </button>
              )}
            </div>
          ))}
          {data.projects.length === 0 && !form && (
            <div className="projects-hint">
              Crée un projet ou ajoute un dossier existant : Claude y aura sa propre mémoire.
            </div>
          )}
        </div>
      </nav>

      <section className="projects-main">
        <header className="projects-head">
          <div className="projects-head-text">
            <h1 className="projects-title">{project ? project.name : 'Mémoire globale'}</h1>
            <div className="start-path" title={project?.path}>
              {project ? displayPath(project.path, data.home) : 'Ce que Claude applique dans tous tes projets'}
            </div>
          </div>
          {project?.exists && (
            <>
              <button className="projects-btn primary" onClick={() => launch(project, onLaunch)}>
                <Sparkles size={13} strokeWidth={1.5} />
                Lancer Claude
              </button>
              <button
                className="icon-btn"
                title="Ouvrir un terminal ici"
                aria-label="Ouvrir un terminal ici"
                onClick={() => launch(project, onOpenTerminal)}
              >
                <SquareTerminal size={15} strokeWidth={1.5} />
              </button>
            </>
          )}
          {readable && (
            <button
              className="icon-btn"
              title="Ouvrir le dossier"
              aria-label="Ouvrir le dossier"
              onClick={async () => unwrap(await api.reveal(scope))}
            >
              <FolderOpen size={15} strokeWidth={1.5} />
            </button>
          )}
          {project && (
            <button
              className="icon-btn"
              title="Retirer de la liste"
              aria-label="Retirer de la liste"
              onClick={() => setConfirmRemove(true)}
            >
              <Unlink size={14} strokeWidth={1.5} />
            </button>
          )}
          <button className="icon-btn" title="Fermer" aria-label="Fermer les projets" onClick={onClose}>
            <X size={15} strokeWidth={1.5} />
          </button>
        </header>

        {confirmRemove && project && (
          <div className="note-error projects-confirm">
            Retirer « {project.name} » de la liste ? Le dossier et sa mémoire restent sur ton disque.
            <div className="projects-row">
              <button className="projects-btn" onClick={removeProject}>
                Retirer
              </button>
              <button className="projects-btn" onClick={() => setConfirmRemove(false)}>
                Annuler
              </button>
            </div>
          </div>
        )}

        <div className="projects-body">
          {readable && (
            <div className="projects-map">
              <div className="projects-tools">
                <div className="projects-search">
                  <Search size={13} strokeWidth={1.5} />
                  <input
                    value={query}
                    placeholder="Chercher une note"
                    aria-label="Chercher une note"
                    onChange={(e) => setQuery(e.target.value)}
                  />
                </div>
                <button className="projects-btn" onClick={() => openNote(null)}>
                  <Plus size={13} strokeWidth={1.5} />
                  Note
                </button>
              </div>
              {found && (
                <ul className="projects-results">
                  {found.slice(0, 50).map((n) => (
                    <li key={n.name}>
                      <button onClick={() => openNote(n.name)}>
                        <span>{n.name}</span>
                        <small>{n.summary}</small>
                      </button>
                    </li>
                  ))}
                  {found.length === 0 && <li className="projects-hint">Aucune note trouvée.</li>}
                </ul>
              )}
              {notes.length > 0 ? (
                <MemoryGraph
                  key={scope}
                  notes={notes}
                  globalNotes={globalNotes}
                  selectedKey={open?.name ? noteKey(open.name) : null}
                  matches={matches}
                  theme={theme}
                  onOpen={(node) =>
                    node.kind === 'global' ? selectScope(GLOBAL, node.name) : openNote(node.name)
                  }
                />
              ) : (
                <div className="projects-empty">
                  <p>Aucune note pour l’instant.</p>
                  <p>
                    {project
                      ? 'Lance Claude dans ce projet : il notera ici ce qui est important à retenir.'
                      : 'Depuis n’importe quel projet, Claude note ici ce qui vaut pour tous.'}
                  </p>
                </div>
              )}
            </div>
          )}
          {!readable && (
            <div className="projects-empty">
              <p>Le dossier de ce projet est introuvable.</p>
              <p>Il a été déplacé ou supprimé, ou son disque est débranché.</p>
            </div>
          )}
          {readable && open && (
            <NotePanel
              key={`${scope}/${open.name === null ? '' : noteKey(open.name)}`}
              scope={scope}
              name={open.name}
              notes={notes}
              onOpen={followLink}
              onSaved={(name) => {
                setDirty(false);
                setOpen({ name });
              }}
              onClose={() => {
                setDirty(false);
                setOpen(null);
              }}
              onDirty={setDirty}
            />
          )}
        </div>
      </section>
    </div>
  );
}
