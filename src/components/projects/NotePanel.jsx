import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Pencil, Trash2, X } from 'lucide-react';
import NoteText from './NoteText.jsx';
import { noteKey } from '../../projects/graph.js';

/**
 * Une note : lecture, modification, suppression. `name` absent ou inconnu =
 * nouvelle note. Si Claude modifie la note pendant qu'on l'écrit, rien n'est
 * écrasé en silence : le main refuse (révision) et on demande quoi garder.
 *
 * @param {{ scope: string, name: string | null, notes: object[], onOpen: (name: string) => void,
 *   onSaved: (name: string) => void, onClose: () => void, onDirty: (dirty: boolean) => void }} props
 */
export default function NotePanel({ scope, name, notes, onOpen, onSaved, onClose, onDirty }) {
  const [note, setNote] = useState(null); // version enregistrée, null = nouvelle
  const [draft, setDraft] = useState(null); // { name, summary, content } en cours d'écriture
  const [error, setError] = useState(null); // { text, conflict }
  const [confirmDelete, setConfirmDelete] = useState(false);
  const draftRef = useRef(draft);
  draftRef.current = draft;

  const load = useCallback(async () => {
    const res = name ? await window.terma.projects.readNote(scope, name) : { ok: null };
    if (res.error) {
      setError({ text: res.error });
      return;
    }
    setError(null);
    setNote(res.ok);
    setDraft(res.ok ? null : { name: name || '', summary: '', content: '' });
  }, [scope, name]);

  // au montage, puis quand le dossier change (Claude écrit), sauf en pleine saisie
  useEffect(() => {
    if (!draftRef.current) load();
  }, [load, notes]);

  useEffect(() => {
    onDirty(!!draft && !!(draft.content.trim() || draft.summary.trim()));
    return () => onDirty(false);
  }, [draft, onDirty]);

  const save = async (revision) => {
    const res = await window.terma.projects.writeNote(scope, { ...draft, revision });
    if (res.error) {
      setError({ text: res.error, conflict: res.code === 'conflict' });
      return;
    }
    setError(null);
    setNote(res.ok);
    setDraft(null);
    onSaved(res.ok.name);
  };

  /** Conflit, « garder ma version » : l'autre version part dans l'historique. */
  const overwrite = async () => {
    const res = await window.terma.projects.readNote(scope, draft.name);
    if (res.error) setError({ text: res.error });
    else save(res.ok?.revision ?? null);
  };

  const remove = async () => {
    const res = await window.terma.projects.removeNote(scope, note.name);
    if (res.error) setError({ text: res.error });
    else onClose();
  };

  if (!note && !draft) {
    return <aside className="note-panel">{error && <div className="note-error">{error.text}</div>}</aside>;
  }

  const key = noteKey(note?.name);
  const backlinks = note ? notes.filter((n) => n.links.some((l) => noteKey(l) === key)) : [];
  const patch = (change) => setDraft((d) => ({ ...d, ...change }));

  return (
    <aside className="note-panel" aria-label={note ? note.name : 'Nouvelle note'}>
      <div className="note-head">
        {note ? (
          <h2 className="note-title">{note.name}</h2>
        ) : (
          <input
            className="note-input title"
            value={draft.name}
            placeholder="Titre de la note"
            aria-label="Titre de la note"
            maxLength={80}
            autoFocus={!draft.name}
            onChange={(e) => patch({ name: e.target.value })}
          />
        )}
        {note && !draft && (
          <>
            <button
              className="icon-btn small"
              title="Modifier"
              aria-label="Modifier"
              onClick={() => setDraft({ name: note.name, summary: note.summary, content: note.content })}
            >
              <Pencil size={13} strokeWidth={1.5} />
            </button>
            <button
              className="icon-btn small danger"
              title="Supprimer"
              aria-label="Supprimer"
              onClick={() => setConfirmDelete(true)}
            >
              <Trash2 size={13} strokeWidth={1.5} />
            </button>
          </>
        )}
        <button className="icon-btn small" title="Fermer" aria-label="Fermer la note" onClick={onClose}>
          <X size={14} strokeWidth={1.5} />
        </button>
      </div>

      {error && (
        <div className="note-error">
          {error.text}
          {error.conflict && (
            <div className="projects-row">
              <button className="projects-btn" onClick={load}>
                Voir l’autre version
              </button>
              <button className="projects-btn" onClick={overwrite}>
                Garder la mienne
              </button>
            </div>
          )}
        </div>
      )}

      {confirmDelete && (
        <div className="note-error">
          Supprimer cette note ? Sa dernière version reste dans le dossier .history de la mémoire.
          <div className="projects-row">
            <button className="projects-btn danger" onClick={remove}>
              Supprimer
            </button>
            <button className="projects-btn" onClick={() => setConfirmDelete(false)}>
              Annuler
            </button>
          </div>
        </div>
      )}

      {draft ? (
        <>
          <input
            className="note-input"
            value={draft.summary}
            placeholder="En une phrase, ce que dit la note"
            aria-label="Résumé"
            maxLength={240}
            onChange={(e) => patch({ summary: e.target.value })}
          />
          <textarea
            className="note-input area"
            value={draft.content}
            placeholder="Écris [[Nom d’une note]] pour la relier à une autre."
            aria-label="Texte de la note"
            spellCheck={false}
            onChange={(e) => patch({ content: e.target.value })}
          />
          <div className="projects-row">
            <button
              className="projects-btn primary"
              disabled={!draft.name.trim() || !draft.content.trim()}
              onClick={() => save(note ? note.revision : null)}
            >
              Enregistrer
            </button>
            <button className="projects-btn" onClick={() => (note ? setDraft(null) : onClose())}>
              Annuler
            </button>
          </div>
        </>
      ) : (
        <div className="note-body">
          {note.summary && <p className="note-summary">{note.summary}</p>}
          <NoteText content={note.content} onLink={onOpen} />
          {backlinks.length > 0 && (
            <div className="note-backlinks">
              <div className="start-label">Citée par</div>
              {backlinks.map((n) => (
                <button key={n.name} className="note-link" onClick={() => onOpen(n.name)}>
                  {n.name}
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </aside>
  );
}
