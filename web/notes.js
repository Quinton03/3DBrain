// Notes: general (whole-map) notes + per-region notes, persisted to the
// companion (notes/notes.json). Deletes are soft (tombstones) so they survive
// the cross-computer field-merge.

import { el, getJSON, postJSON, toast, relTime, uuid } from "./api.js";

let data = { version: 1, global: [], regions: {} };
let currentRegion = null; // { key, label }
let saveTimer = null;

export async function initNotes() {
  el("globalNoteSave").addEventListener("click", () => addNote("global"));
  el("regionNoteSave").addEventListener("click", () => addNote("region"));
  await reloadNotes();
}

export async function reloadNotes() {
  try {
    data = normalize(await getJSON("/api/notes"));
  } catch (e) {
    toast("Could not load notes: " + e.message, "bad");
    data = { version: 1, global: [], regions: {} };
  }
  render();
}

export function setRegion(key, label) {
  currentRegion = key ? { key, label: label || key } : null;
  renderRegion();
}

function normalize(obj) {
  obj = obj || {};
  return { version: obj.version || 1, global: obj.global || [], regions: obj.regions || {} };
}

function save() {
  // Debounce rapid edits into one POST.
  clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    try {
      await postJSON("/api/notes", data);
    } catch (e) {
      toast("Save failed: " + e.message, "bad");
    }
  }, 250);
}

function live(list) {
  return (list || []).filter((n) => !n.deleted).sort((a, b) => (a.created || 0) - (b.created || 0));
}

function addNote(scope) {
  const input = el(scope === "global" ? "globalNoteInput" : "regionNoteInput");
  const text = input.value.trim();
  if (!text) return;
  const now = Date.now();
  const note = { id: uuid(), text, created: now, modified: now, deleted: false };
  if (scope === "global") {
    data.global.push(note);
  } else {
    if (!currentRegion) return;
    (data.regions[currentRegion.key] ||= []).push(note);
  }
  input.value = "";
  save();
  render();
}

function findNote(scope, id) {
  const list = scope === "global" ? data.global : (data.regions[currentRegion?.key] || []);
  return list.find((n) => n.id === id);
}

function editNote(scope, id, text) {
  const n = findNote(scope, id);
  if (!n) return;
  n.text = text;
  n.modified = Date.now();
  save();
  render();
}

function deleteNote(scope, id) {
  const n = findNote(scope, id);
  if (!n) return;
  n.deleted = true;          // tombstone (survives merge)
  n.modified = Date.now();
  save();
  render();
}

// ---- rendering ----

function render() {
  renderList(el("globalNotesList"), live(data.global), "global");
  renderRegion();
}

function renderRegion() {
  const heading = el("regionNotesHeading");
  const emptyMsg = el("regionNotesEmpty");
  const addBox = el("regionNotesAdd");
  const listEl = el("regionNotesList");

  if (!currentRegion) {
    heading.textContent = "Region notes";
    emptyMsg.hidden = false;
    addBox.hidden = true;
    listEl.innerHTML = "";
    return;
  }
  heading.textContent = "Notes for: " + currentRegion.label;
  emptyMsg.hidden = true;
  addBox.hidden = false;
  renderList(listEl, live(data.regions[currentRegion.key] || []), "region");
}

function renderList(container, notes, scope) {
  container.innerHTML = "";
  for (const note of notes) container.appendChild(renderNote(note, scope));
}

function renderNote(note, scope) {
  const wrap = document.createElement("div");
  wrap.className = "note";

  const textDiv = document.createElement("div");
  textDiv.className = "note-text";
  textDiv.textContent = note.text;
  wrap.appendChild(textDiv);

  const meta = document.createElement("div");
  meta.className = "note-meta";
  meta.textContent = "edited " + relTime(note.modified);
  wrap.appendChild(meta);

  const actions = document.createElement("div");
  actions.className = "note-actions";
  const editBtn = document.createElement("button");
  editBtn.textContent = "Edit";
  editBtn.addEventListener("click", () => beginEdit(wrap, note, scope));
  const delBtn = document.createElement("button");
  delBtn.className = "del";
  delBtn.textContent = "Delete";
  delBtn.addEventListener("click", () => { if (confirm("Delete this note?")) deleteNote(scope, note.id); });
  actions.append(editBtn, delBtn);
  wrap.appendChild(actions);

  return wrap;
}

function beginEdit(wrap, note, scope) {
  wrap.innerHTML = "";
  const ta = document.createElement("textarea");
  ta.rows = 3; ta.value = note.text;
  ta.style.width = "100%";
  const row = document.createElement("div");
  row.className = "note-actions";
  const saveBtn = document.createElement("button");
  saveBtn.textContent = "Save";
  saveBtn.addEventListener("click", () => editNote(scope, note.id, ta.value.trim() || note.text));
  const cancel = document.createElement("button");
  cancel.textContent = "Cancel";
  cancel.addEventListener("click", render);
  row.append(saveBtn, cancel);
  wrap.append(ta, row);
  ta.focus();
}
