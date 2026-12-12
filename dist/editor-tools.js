const $ = id => document.getElementById(id);

// Clang locations count bytes. Convert to CodeMirror's UTF-16 character
// offsets, including for source lines containing Arabic comments or strings.
export function sourceColumn(line, column) {
  const target = Math.max(0, column - 1);
  if (/^[\x00-\x7f]*$/.test(line)) return Math.min(target, line.length);
  let offset = 0, bytes = 0;
  for (const character of line) {
    const code = character.codePointAt(0);
    bytes += code < 128 ? 1 : code < 2048 ? 2 : code < 65536 ? 3 : 4;
    if (bytes > target) break;
    offset += character.length;
  }
  return offset;
}

export function suggestedEdit(text, column, message) {
  const from = sourceColumn(text, column);
  // Offer only literal, local corrections the compiler explicitly identified.
  if (/^expected ';' (?:after|at end of) /.test(message) &&
      /\S$/.test(text.slice(0, from)) && !/^\s*;/.test(text.slice(from))) {
    return {from, to:from, value:';', label:'Add ;'};
  }
  const match = /^(?:use of undeclared identifier|unknown type name) '(\w+)'; did you mean '(\w+)'\?/.exec(message);
  if (match && text.slice(from, from + match[1].length) === match[1] && match[1] !== match[2]) {
    return {from, to:from + match[1].length, value:match[2], label:'Use ' + match[2]};
  }
  if (message.startsWith("'main' must return 'int'") && /^void\s+main\s*\(/.test(text.slice(from))) {
    return {from, to:from + 4, value:'int', label:'Use int'};
  }
  return null;
}

export function insertCode(cm, text, from = cm.getCursor('from'), to = cm.getCursor('to')) {
  const indent = cm.getLine(from.line).slice(0, from.ch).match(/^\s*/)[0];
  const code = text.replace(/\n/g, '\n' + indent);
  cm.operation(() => {
    const end = cm.indexFromPos(from) + code.length;
    cm.replaceRange(code, from, to, 'insertExample');
    cm.setCursor(cm.posFromIndex(end));
  });
  cm.focus();
  cm.scrollIntoView(cm.getCursor(), 32);
}

// Picking a point switches a phone from the canvas back to the editor.
// Let the user confirm a destination before modifying any source.
export function setupPlacement(cm) {
  const bar = $('placementBar'), accept = $('placeCode');
  let sample = '', statement, range;

  function update() {
    if (bar.hidden) return;
    const from = cm.getCursor('from'), to = cm.getCursor('to');
    const line = from.line, text = cm.getLine(line);
    const match = statement.exec(text);
    range = null;
    if (cm.somethingSelected()) {
      if (line === to.line) range = {from, to, label:'Replace selection'};
    } else if (!text.trim()) {
      const end = {line, ch:text.length};
      range = {from:end, to:end, label:'Insert'};
    } else if (match) {
      range = {from:{line, ch:match[1].length}, to:{line, ch:match[0].length}, label:'Replace'};
    }
    accept.disabled = !range;
    accept.textContent = range?.label || 'Insert';
    $('placementHint').textContent = range ? 'Line ' + (line + 1) + ' · Move the cursor to change the target.' :
      'Choose a matching call, a blank line or a selection on one line.';
  }
  function close() {
    bar.hidden = true;
    sample = '';
    range = null;
  }
  function cancel() { close(); cm.focus(); }
  $('cancelPlacement').onclick = cancel;
  accept.onclick = () => {
    if (bar.hidden || !range) return;
    const {from, to} = range, code = sample;
    close();
    insertCode(cm, code, from, to);
  };
  bar.onkeydown = event => {
    if (event.key === 'Escape') { event.preventDefault(); cancel(); }
  };
  cm.on('cursorActivity', update);
  cm.on('changes', () => { if (!bar.hidden) close(); });
  cm.addKeyMap({'Esc': () => bar.hidden ? CodeMirror.Pass : cancel()});
  return {
    close,
    open(code) {
      sample = code;
      statement = code.startsWith('glVertex2f(')
        ? /^(\s*)glVertex2f\s*\([^;]*\)\s*;(?=\s*(?:\/\/.*)?$)/
        : /^(\s*)glColor3f\s*\([^;]*\)\s*;(?=\s*(?:\/\/.*)?$)/;
      $('placementCode').textContent = code;
      bar.hidden = false;
      update();
      // In a just-opened file, suggest the first matching call. Never
      // prepend a drawing statement to a header or auto-apply the edit.
      if (!range && !cm.somethingSelected() && cm.getCursor().line === 0) {
        for (let line = 0; line < cm.lineCount(); line++) {
          const match = statement.exec(cm.getLine(line));
          if (match) { cm.setCursor({line, ch:match[1].length}); break; }
        }
      }
      cm.refresh();
      cm.scrollIntoView(cm.getCursor(), 40);
      if (accept.disabled) $('cancelPlacement').focus();
      else accept.focus();
    }
  };
}

function setupFind(cm, toast) {
  const bar = $('findBar'), field = $('findText'), replacement = $('replaceText');
  let positions = [], index = -1, anchor = 0, overlay = null, changing = false;

  function clearMarks() {
    if (overlay) cm.removeOverlay(overlay);
    overlay = null;
    positions = [];
    index = -1;
  }

  function close(focus = true) {
    clearMarks();
    bar.hidden = true;
    $('findBtn').setAttribute('aria-expanded', 'false');
    if (focus) cm.focus();
  }

  function select(i) {
    if (!positions.length) return;
    index = (i + positions.length) % positions.length;
    const at = positions[index];
    const start = cm.posFromIndex(at);
    cm.setSelection(start, cm.posFromIndex(at + field.value.length), {scroll: false});
    cm.scrollIntoView(start, 44);
    $('findCount').textContent = (index + 1) + '/' + positions.length;
  }

  function search(choose = true) {
    clearMarks();
    const query = field.value;
    const lineMode = /^:\d*$/.test(query);
    const line = lineMode ? Number(query.slice(1)) : 0;
    const canGo = line > 0 && line <= cm.lineCount();
    if (!lineMode && query) {
      const escaped = query.replace(/[.*+?^$()|[\]{}\\]/g, '\\$&');
      const re = new RegExp(escaped, $('findCase').getAttribute('aria-pressed') === 'true' ? 'g' : 'gi');
      const text = cm.getValue();
      let match;
      while ((match = re.exec(text))) positions.push(match.index);
      if (positions.length) {
        overlay = {token(stream) {
          re.lastIndex = stream.pos;
          const token = re.exec(stream.string);
          if (!token) { stream.skipToEnd(); return; }
          if (token.index > stream.pos) { stream.pos = token.index; return; }
          stream.pos = re.lastIndex;
          return 'search-hit';
        }};
        cm.addOverlay(overlay);
      }
    }
    $('findCount').textContent = lineMode ? '1–' + cm.lineCount() : query ? String(positions.length) : '';
    $('findPrev').disabled = !positions.length;
    $('findNext').disabled = !positions.length && !canGo;
    $('findNext').title = lineMode ? 'Go to line (Enter)' : 'Next match (Enter)';
    $('replaceOne').disabled = $('replaceAll').disabled = !positions.length;
    if (choose && positions.length) {
      const i = positions.findIndex(at => at >= anchor);
      select(i < 0 ? 0 : i);
    }
  }

  function next(direction) {
    if (/^:\d+$/.test(field.value)) {
      const line = Number(field.value.slice(1));
      if (line < 1 || line > cm.lineCount()) { toast('Enter a line from 1 to ' + cm.lineCount() + '.'); return; }
      close();
      cm.setCursor({line:line - 1, ch:0});
      cm.scrollIntoView(cm.getCursor(), 60);
      return;
    }
    if (index < 0) anchor = cm.indexFromPos(cm.getCursor());
    if (index < 0 && direction > 0) search();
    else select(index < 0 ? -1 : index + direction);
  }

  function setReplace(visible) {
    $('replaceRow').hidden = !visible;
    $('replaceToggle').setAttribute('aria-expanded', String(visible));
    $('replaceToggle').setAttribute('aria-label', visible ? 'Hide replacement' : 'Show replacement');
  }

  function open(mode) {
    const selection = cm.getSelection();
    bar.hidden = false;
    $('findBtn').setAttribute('aria-expanded', 'true');
    if (mode === 'line') field.value = ':';
    else if (selection && !selection.includes('\n') && selection.length <= 200) field.value = selection;
    else if (field.value.startsWith(':')) field.value = '';
    anchor = cm.indexFromPos(cm.getCursor('from'));
    setReplace(mode === 'replace');
    field.focus();
    if (mode === 'line') field.setSelectionRange(1, 1);
    else field.select();
    search();
  }

  function replace(all) {
    if (!positions.length) return;
    if (!all && (index < 0 || cm.indexFromPos(cm.getCursor('from')) !== positions[index] ||
        cm.getSelection().length !== field.value.length)) {
      anchor = cm.indexFromPos(cm.getCursor());
      search();
      return;
    }
    const value = replacement.value, length = field.value.length;
    changing = true;
    try {
      if (all) {
        const text = cm.getValue(), parts = [];
        let offset = 0;
        for (const at of positions) {
          parts.push(text.slice(offset, at), value);
          offset = at + length;
        }
        parts.push(text.slice(offset));
        anchor = positions[0] + value.length;
        cm.replaceRange(parts.join(''), {line:0,ch:0}, cm.posFromIndex(text.length), 'replaceAll');
        cm.setCursor(cm.posFromIndex(anchor));
        toast('Replaced ' + positions.length + (positions.length === 1 ? ' match.' : ' matches.'));
      } else {
        anchor = positions[index] + value.length;
        cm.replaceSelection(value, 'end', 'replaceOne');
      }
    } finally { changing = false; }
    search(!all);
    // The action button disables itself when the last match disappears.
    // Keep Esc and keyboard navigation inside the find bar.
    replacement.focus();
  }

  cm.on('changes', () => { if (!bar.hidden && !changing) search(false); });
  cm.addKeyMap({
    'Ctrl-F': () => open(), 'Cmd-F': () => open(),
    'Ctrl-H': () => open('replace'), 'Cmd-Alt-F': () => open('replace'),
    'Ctrl-G': () => open('line'), 'Cmd-G': () => open('line'),
    'Esc': () => bar.hidden ? CodeMirror.Pass : close()
  });
  $('findBtn').onclick = () => bar.hidden ? open() : close();
  $('findClose').onclick = () => close();
  field.oninput = () => search();
  $('findNext').onclick = () => next(1);
  $('findPrev').onclick = () => next(-1);
  $('findCase').onclick = e => {
    const button = e.currentTarget;
    button.setAttribute('aria-pressed', String(button.getAttribute('aria-pressed') !== 'true'));
    search();
  };
  $('replaceToggle').onclick = () => {
    setReplace($('replaceRow').hidden);
    ($('replaceRow').hidden ? field : replacement).focus();
  };
  $('replaceOne').onclick = () => replace(false);
  $('replaceAll').onclick = () => replace(true);
  bar.addEventListener('keydown', event => {
    if (event.key === 'Escape') {
      event.preventDefault();
      close();
    } else if (event.key === 'Enter' && event.target.tagName === 'INPUT' && !event.isComposing && !event.ctrlKey && !event.metaKey) {
      event.preventDefault();
      if (event.target === replacement) replace(false);
      else next(event.shiftKey ? -1 : 1);
    }
  });
  return () => { close(false); field.value = replacement.value = ''; };
}

function setupReference(cm, toast) {
  const dialog = $('referenceDialog'), query = $('referenceQuery'), list = $('referenceList');
  let data, filtered, current, range;
  function choose(index, scroll = true) {
    if (!filtered.length) return;
    current = (index + filtered.length) % filtered.length;
    const entry = filtered[current];
    for (const button of list.children) button.setAttribute('aria-pressed', String(button === list.children[current]));
    if (scroll) list.children[current].scrollIntoView({block:'nearest'});
    $('referenceSignature').textContent = entry.signature;
    $('referenceNote').textContent = entry.note;
    $('referenceExample').textContent = entry.sample;
  }
  function filter() {
    const needle = query.value.trim().toLowerCase();
    const words = needle.split(/\s+/);
    const rank = item => item.name.toLowerCase().startsWith(needle) ? 0 : item.name.toLowerCase().includes(needle) ? 1 : 2;
    filtered = data.filter(item => words.every(word => item.search.includes(word))).sort((a,b) => rank(a) - rank(b));
    list.replaceChildren();
    list.scrollTop = 0;
    $('referenceDetail').hidden = !filtered.length;
    $('insertName').disabled = $('insertExample').disabled = !filtered.length;
    if (!filtered.length) {
      list.textContent = 'No matches. Try a shorter name or a topic like “camera”.';
      return;
    }
    const fragment = document.createDocumentFragment();
    filtered.forEach((entry, i) => {
      const item = document.createElement('button');
      const name = document.createElement('code'), group = document.createElement('span');
      name.textContent = entry.name;
      group.textContent = entry.group;
      item.append(name, group);
      item.onclick = () => choose(i, false);
      fragment.append(item);
    });
    list.append(fragment);
    choose(0, false);
  }
  async function open(useWord) {
    const from = {...cm.getCursor('from')}, to = {...cm.getCursor('to')};
    let seed = cm.getSelection();
    if (useWord && !seed) {
      const word = cm.findWordAt(from);
      const text = cm.getRange(word.anchor, word.head);
      if (/^gl\w*$/i.test(text)) {
        seed = text;
        from.ch = word.anchor.ch;
        to.ch = word.head.ch;
      }
    }
    range = {from, to};
    query.value = /^[\w]{1,64}$/.test(seed) ? seed : '';
    dialog.showModal();
    query.focus();
    query.select();
    if (!data) {
      list.textContent = 'Loading reference…';
      $('referenceDetail').hidden = true;
      $('insertName').disabled = $('insertExample').disabled = true;
      try { data = (await import('./gl-reference.js?v=1')).reference; }
      catch { dialog.close(); toast('Reference unavailable. Check your connection and try again.'); return; }
    }
    if (dialog.open) filter();
  }
  function insert(key) {
    const entry = filtered?.[current];
    if (!entry || !range || !dialog.open) return;
    const {from, to} = range;
    dialog.close();
    insertCode(cm, entry[key], from, to);
  }
  $('closeReference').onclick = () => dialog.close();
  $('referenceBtn').onclick = () => open(false);
  $('insertExample').onclick = () => insert('sample');
  $('insertName').onclick = () => insert('name');
  query.oninput = () => { if (data) filter(); };
  query.onkeydown = event => {
    if (!data || event.isComposing) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      choose(current + (event.key === 'ArrowDown' ? 1 : -1));
    } else if (event.key === 'Enter') {
      event.preventDefault();
      insert(event.shiftKey ? 'sample' : 'name');
    }
  };
  cm.addKeyMap({'Ctrl-Space': () => open(true)});
  return () => { if (dialog.open) dialog.close(); };
}

export function setupEditorTools(cm, toast) {
  const clearSearch = setupFind(cm, toast);
  const closeReference = setupReference(cm, toast);
  return () => { clearSearch(); closeReference(); };
}
