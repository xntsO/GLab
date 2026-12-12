import {sameSnapshot, validSnapshot} from './backup.js?v=5';

const slots = {
  run: 'Last successful run',
  manual: 'My checkpoint',
  previous: 'Before replacement'
};
const key = (id, slot) => 'gllab:version:v1:' + id + ':' + slot;
// Drafts are the priority. Larger snapshots and quota failures stay in this tab.
const temporary = new Map();
const maxStoredLength = 128 * 1024;

function readVersion(id, slot) {
  const name = key(id, slot);
  if (temporary.has(name)) return temporary.get(name);
  try {
    const value = JSON.parse(localStorage.getItem(name));
    if (validSnapshot(value) && Number.isFinite(value.time)) return value;
  } catch {}
  return null;
}

export function rememberVersion(id, slot, value) {
  const name = key(id, slot);
  const record = {code: value.code, language: value.language, stem:value.stem, time:Date.now()};
  if (record.code.length <= maxStoredLength) {
    try {
      localStorage.setItem(name, JSON.stringify(record));
      temporary.delete(name);
      return true;
    } catch {}
  }
  temporary.set(name, {...record, temporary: true});
  return false;
}

export function setupVersions({getId, getSource, restore, toast}) {
  const dialog = document.getElementById('versionsDialog');
  const list = document.getElementById('versionList');
  const preview = document.getElementById('versionPreview');
  const restoreBtn = document.getElementById('restoreVersion');
  const saveBtn = document.getElementById('saveVersion');
  const info = document.getElementById('versionInfo');
  let selected, owner;

  function show(preferred) {
    const current = getSource();
    const versions = Object.keys(slots).map(slot => ({slot, value: readVersion(owner, slot)}))
      .filter(entry => entry.value);
    list.replaceChildren();
    preview.hidden = restoreBtn.hidden = !versions.length;
    saveBtn.disabled = versions.some(v => v.slot === 'manual' && sameSnapshot(v.value, current));
    if (!versions.length) {
      info.textContent = 'Save a checkpoint now, or run your program to keep a working copy here.';
      preview.textContent = '';
      return;
    }
    const select = ({slot, value}) => {
      selected = value;
      for (const button of list.children) {
        button.setAttribute('aria-pressed', String(button.dataset.slot === slot));
      }
      preview.textContent = value.code || '(Empty file)';
      preview.scrollTop = preview.scrollLeft = 0;
      restoreBtn.disabled = sameSnapshot(current, value);
      const where = value.temporary ? 'This tab only' : 'This browser';
      const time = new Date(value.time).toLocaleString('en-GB', {dateStyle:'medium', timeStyle:'medium'});
      const lang = value.language === 'cpp' ? 'C++17' : 'C11';
      info.textContent = [lang, time, where, restoreBtn.disabled ? 'Current code' : ''].filter(Boolean).join(' · ');
    };
    for (const entry of versions) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'small-button';
      button.dataset.slot = entry.slot;
      button.textContent = slots[entry.slot];
      button.addEventListener('click', () => select(entry));
      list.append(button);
    }
    select(versions.find(entry => entry.slot === preferred) ||
      versions.find(entry => !sameSnapshot(entry.value, current)) || versions[0]);
  }

  document.getElementById('versionsBtn').addEventListener('click', () => {
    owner = getId();
    show();
    dialog.showModal();
  });
  document.getElementById('closeVersions').addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => {
    if (dialog.open) return;
    selected = null;
    preview.textContent = '';
    list.replaceChildren();
  });
  saveBtn.addEventListener('click', () => {
    if (owner !== getId()) return dialog.close();
    const stored = rememberVersion(owner, 'manual', getSource());
    show('manual');
    info.textContent = (stored ? 'Checkpoint saved. ' : 'Storage limited. Keep a download. ') + info.textContent;
    list.querySelector('[data-slot="manual"]').focus();
  });
  restoreBtn.addEventListener('click', () => {
    if (owner !== getId() || !selected || restoreBtn.disabled) return;
    const stored = rememberVersion(owner, 'previous', getSource());
    const value = selected;
    dialog.close();
    restore(value);
    toast(stored ? 'Restored. Your previous code is in Versions.' : 'Restored. Your previous code is available in this tab only.');
  });
}
