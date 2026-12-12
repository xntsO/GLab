import {matchEntries, signatureFor, sourceEntries} from './completion-data.js?v=1';

function callAt(left) {
  // Stay on this line. Ignore commas inside strings and nested expressions.
  const text = left.slice(-2048).replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, ' ');
  let depth = 0, arg = 0;
  for (let i = text.length - 1; i >= 0; i--) {
    if (text[i] === ')') depth++;
    if (text[i] === '(') {
      if (depth) { depth--; continue; }
      const name = text.slice(0, i).match(/(\w+)\s*$/)?.[1];
      return {name, arg};
    }
    if (!depth && text[i] === ',') arg++;
    if (!depth && /[;{}]/.test(text[i])) break;
  }
  return {};
}

function readWord(cm) {
  const pos = cm.getCursor(), line = cm.getLine(pos.line);
  const left = line.slice(0, pos.ch), right = line.slice(pos.ch);
  const include = left.match(/^\s*#\s*include\s*[<"]([\w./]*)$/);
  const type = cm.getTokenTypeAt(pos) || '';
  if (type.includes('comment') || (!include && type.includes('string'))) return null;
  const {name:parent, arg} = callAt(left);
  const prefix = include?.[1] ?? left.match(/(?:^\s*#\w*|\b[A-Za-z_]\w*)$/)?.[0].trimStart() ?? '';
  const start = pos.ch - prefix.length, before = left.slice(0, start);
  const suffix = (include ? /^[\w./]*/ : /^\w*/).exec(right)[0];
  const isCpp = cm.getOption('mode') === 'text/x-c++src';
  const show = prefix.length >= 2 || !!include || (isCpp && /\bstd::$/.test(before));
  return {pos, prefix, before, parent, arg, show, suffix, after:right.slice(suffix.length),
    from:{line:pos.line, ch:start}, to:{line:pos.line, ch:pos.ch + suffix.length},
    isCpp};
}

// Use the exact same edit for the preview and for Tab. Leave existing arguments,
// callbacks and delimiters alone, even in the middle of an existing call.
function editFor(item, word) {
  let text = item.name, back = 0;
  const {before, after, parent} = word;
  if (item.kind === 'function') {
    const callback = /^(?:glut\w*Func|glutCreateMenu|glfwSet\w*Callback|orbitInstall|emscripten_set_main_loop(?:_arg)?)$/.test(parent);
    if (!callback && !/^\s*\(/.test(after) && !/(?:&|\b(?:void|int|float|double|auto|char|bool)\s+)$/.test(before)) {
      text += '()';
      if (item.detail !== '()') back = 1;
    }
  } else if (item.kind === 'header') {
    const close = before.endsWith('<') ? '>' : '"';
    if (!after.startsWith(close)) text += close;
  } else if (item.name === '#include' && !/^\s*[<"]/.test(after)) {
    text += ' <>';
    back = 1;
  }
  return {text, back};
}

const icons = {function:'ƒ', constant:'#', variable:'x', keyword:'‹›', type:'T', name:'x', directive:'#', header:'h'};
function span(className, text) {
  const el = document.createElement('span');
  el.className = className;
  el.textContent = text;
  return el;
}

export function setupCompletions(cm) {
  const input = cm.getInputField(), wrapper = cm.getWrapperElement();
  const menu = document.getElementById('completionMenu'), list = document.getElementById('completionList');
  const rows = document.getElementById('completionRows'), count = document.getElementById('completionCount');
  const hint = document.getElementById('parameterHint');
  input.setAttribute('aria-autocomplete', 'both');
  const ghost = span('completion-ghost', '');
  ghost.setAttribute('aria-hidden', 'true');
  let active = null, local = null, composing = false;
  let rowHeight, firstRow, lastRow, layoutFrame;

  function close() {
    if (!active) return;
    active = null;
    menu.hidden = hint.hidden = true;
    input.removeAttribute('aria-activedescendant');
    input.removeAttribute('aria-controls');
    ghost.remove();
    if (rows.childElementCount) rows.replaceChildren();
  }

  function stillHere() {
    const cursor = cm.getCursor(), pos = active?.word.pos;
    return pos && pos.line === cursor.line && pos.ch === cursor.ch &&
      !cm.somethingSelected() && cm.listSelections().length === 1;
  }

  // Window the list so "gl" can expose the entire catalogue with a handful of rows.
  function drawRows(force = false) {
    if (!active?.items) return;
    const {items, word, index} = active;
    const start = Math.max(0, Math.floor(list.scrollTop / rowHeight) - 3);
    const end = Math.min(items.length, Math.ceil((list.scrollTop + list.clientHeight) / rowHeight) + 3);
    if (rows.childElementCount && firstRow === start && lastRow === end) {
      // Arrow keys often change only the selection, not the visible rows.
      if (force) {
        rows.querySelector('[aria-selected=true]')?.setAttribute('aria-selected', 'false');
        const selected = rows.children[index - start];
        selected?.setAttribute('aria-selected', 'true');
        if (selected) input.setAttribute('aria-activedescendant', selected.id);
      }
      return;
    }
    if (index >= start && index < end) input.setAttribute('aria-activedescendant', 'completion-' + index);
    else input.removeAttribute('aria-activedescendant');
    firstRow = start;
    lastRow = end;
    const fragment = document.createDocumentFragment();
    for (let i = start; i < end; i++) {
      const item = items[i], row = document.createElement('div');
      row.id = 'completion-' + i;
      row.dataset.index = i;
      row.className = 'completion-row';
      row.style.top = i * rowHeight + 'px';
      row.setAttribute('role', 'option');
      row.setAttribute('aria-selected', String(i === index));
      row.setAttribute('aria-setsize', items.length);
      row.setAttribute('aria-posinset', i + 1);
      row.setAttribute('aria-label', item.kind + ' ' + item.name + ' ' + item.detail);
      const icon = span('completion-icon ' + item.kind, icons[item.kind]);
      icon.setAttribute('aria-hidden', 'true');
      const label = span('completion-name', '');
      label.append(span('completion-match', item.name.slice(0, word.prefix.length)), item.name.slice(word.prefix.length));
      row.append(icon, label, span('completion-detail', item.detail));
      fragment.append(row);
    }
    rows.replaceChildren(fragment);
  }

  function position() {
    if (!active) return;
    const {word, items} = active;
    const popup = items ? menu : hint;
    const cursor = cm.cursorCoords(word.pos, 'window'), start = cm.cursorCoords(word.from, 'window');
    const bounds = wrapper.getBoundingClientRect(), viewport = window.visualViewport;
    const left = Math.max(bounds.left, viewport?.offsetLeft || 0) + 4;
    const right = Math.min(bounds.right, (viewport?.offsetLeft || 0) + (viewport?.width || innerWidth)) - 4;
    const top = (viewport?.offsetTop || 0) + 6, bottom = top + (viewport?.height || innerHeight) - 12;
    if (cursor.bottom < Math.max(top, bounds.top) || cursor.top > Math.min(bottom, bounds.bottom)
        || cursor.left < left - 4 || cursor.left > right + 4 || right <= left) return close();
    const below = bottom - cursor.bottom - 3, above = cursor.top - top - 3;
    const up = above > below && below < (items ? rowHeight * Math.min(4, items.length) + 32 : 38);
    const room = up ? above : below;
    popup.style.maxWidth = right - left + 'px';
    if (items) {
      ghost.style.left = cursor.left - bounds.left + wrapper.scrollLeft + 'px';
      ghost.style.top = cursor.top - bounds.top + wrapper.scrollTop + 'px';
      ghost.style.maxWidth = Math.max(0, right - cursor.left) + 'px';
      const available = Math.floor((room - 33) / rowHeight);
      list.style.height = Math.min(items.length, 7, Math.max(1, available)) * rowHeight + 'px';
    }
    const anchor = start.top === cursor.top ? start.left : cursor.left;
    popup.style.left = Math.max(left, Math.min(anchor, right - popup.offsetWidth)) + 'px';
    popup.style.top = (up ? cursor.top - popup.offsetHeight - 3 : cursor.bottom + 3) + 'px';
  }

  // During a CodeMirror refresh the line positions can still refer to the old
  // viewport. Measure once the scroll and resize operations have finished.
  function scheduleLayout() {
    if (!active || layoutFrame) return;
    layoutFrame = requestAnimationFrame(() => {
      layoutFrame = null;
      position();
      drawRows();
    });
  }

  function select(index) {
    const {word, items} = active;
    index = (index + items.length) % items.length;
    active.index = index;
    const {text} = editFor(items[index], word);
    // Keep the preview outside CodeMirror's editable DOM. A bookmark at the
    // caret can reset Android's native selection when a closing bracket follows.
    // Only displace trailing punctuation visually. Never obscure existing code.
    const extra = text.slice(word.prefix.length);
    if (extra && !word.suffix && /^[)\]};,>"]*\s*$/.test(word.after)) {
      ghost.textContent = extra;
      ghost.dataset.tail = word.after.trimEnd();
      if (!ghost.isConnected) wrapper.append(ghost);
    } else ghost.remove();
    position();
    if (!active) return;
    const y = index * rowHeight;
    if (list.scrollTop > y) list.scrollTop = y;
    else if (list.scrollTop + list.clientHeight < y + rowHeight) list.scrollTop = y + rowHeight - list.clientHeight;
    drawRows(true);
    count.textContent = (index + 1) + ' / ' + items.length;
    input.setAttribute('aria-controls', list.id);
  }

  function showHint(word) {
    const detail = signatureFor(word.parent) || local?.entries.find(item => item.kind === 'function' && item.name === word.parent)?.detail;
    if (!detail || detail === '()') return;
    const args = detail.slice(1, -1).split(/,\s*/);
    active = {word};
    hint.replaceChildren(word.parent + '(');
    args.forEach((name, i) => {
      if (i) hint.append(', ');
      hint.append(i === word.arg ? span('completion-match', name) : name);
    });
    hint.append(')');
    hint.hidden = false;
    position();
  }

  function accept(index = active?.index) {
    if (!active?.items || !stillHere() || cm.getOption('readOnly')) { close(); return CodeMirror.Pass; }
    const {items, word} = active, {text, back} = editFor(items[index], word);
    cm.operation(() => {
      close();
      cm.replaceRange(text, word.from, word.to, 'complete');
      cm.setCursor({line:word.from.line, ch:word.from.ch + text.length - back});
    });
    cm.focus();
  }

  function update(_, changes) {
    close();
    const [change] = changes;
    const typing = changes.length === 1 && (change.origin === '+input' || change.origin === '+delete');
    if (change.origin === 'complete') {
      const word = readWord(cm);
      if (word?.parent) showHint(word);
      return;
    }
    if (!typing || change.text.length !== 1 || /[;{}\n]/.test(change.text[0] + change.removed.join('\n'))) local = null;
    if (typing && change.text.length === 1) suggest();
  }

  function suggest() {
    if (composing || !cm.hasFocus() || cm.getOption('readOnly') ||
        cm.somethingSelected() || cm.listSelections().length !== 1) return;
    const word = readWord(cm);
    if (!word) return;
    if (!word.show) return showHint(word);
    if (!local || local.line !== word.pos.line || local.start !== word.from.ch) {
      const source = cm.lineCount() <= 5000 ? cm.getValue() : '';
      local = {line:word.pos.line, start:word.from.ch, entries:source.length <= 256 * 1024 ? sourceEntries(source) : []};
    }
    const items = matchEntries({...word, local:local.entries});
    if (!items.length) return showHint(word);
    active = {word, items, index:0};
    menu.hidden = false;
    rowHeight = parseFloat(getComputedStyle(menu).getPropertyValue('--row-height'));
    rows.style.height = items.length * rowHeight + 'px';
    list.scrollTop = 0;
    select(0);
  }

  const move = (direction, page = false) => () => {
    if (!active?.items) return CodeMirror.Pass;
    const next = active.index + direction * (page ? Math.max(1, Math.floor(list.clientHeight / rowHeight)) : 1);
    select(page ? Math.max(0, Math.min(next, active.items.length - 1)) : next);
  };
  cm.addKeyMap({
    Up:move(-1), Down:move(1), PageUp:move(-1, true), PageDown:move(1, true),
    Tab:() => active?.items ? accept() : CodeMirror.Pass,
    Esc:() => active ? close() : CodeMirror.Pass
  });
  cm.on('changes', update);
  cm.on('cursorActivity', () => { if (active && !stillHere()) close(); });
  cm.on('blur', close);
  cm.on('scroll', scheduleLayout);
  cm.on('refresh', scheduleLayout);
  wrapper.addEventListener('scroll', scheduleLayout, {passive:true});
  cm.on('keydown', (_, event) => {
    if (event.isComposing || event.ctrlKey || event.metaKey || event.altKey) close();
  });
  input.addEventListener('compositionstart', () => { composing = true; close(); });
  input.addEventListener('compositionend', event => {
    composing = false;
    // Some mobile keyboards commit the final input before compositionend.
    if (event.data && /[A-Za-z_0-9]$/.test(event.data)) queueMicrotask(() => { if (!active) suggest(); });
  });
  document.addEventListener('pointerdown', event => { if (active && !menu.contains(event.target)) close(); }, true);
  menu.addEventListener('mousedown', event => event.preventDefault());
  list.addEventListener('scroll', () => drawRows(), {passive:true});
  list.addEventListener('click', event => {
    const row = event.target.closest('[data-index]');
    if (row && active?.items) accept(Number(row.dataset.index));
  });
  window.addEventListener('blur', close);
  window.addEventListener('resize', scheduleLayout);
  window.addEventListener('scroll', scheduleLayout, {passive:true});
  window.visualViewport?.addEventListener('resize', scheduleLayout);
  window.visualViewport?.addEventListener('scroll', scheduleLayout);
}
