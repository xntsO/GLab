const $ = id => document.getElementById(id);
const clamp = (value, max) => Math.min(max, Math.max(0, value));

// Only infer a projection from one literal, full-window orthographic setup.
// A dynamic viewport or camera is not invertible from the final image alone.
export function orthoBounds(source) {
  const code = source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, ' ');
  if (/\b(?:glViewport|gluPerspective|glFrustum|gluLookAt|glLoadMatrix\w*|glMultMatrix\w*)\s*\(/.test(code)) return null;
  const matches = [...code.matchAll(/\b(gluOrtho2D|glOrtho)\s*\(([^;]*)\)\s*;/g)];
  if (matches.length !== 1) return null;
  const [, name, args] = matches[0];
  const parts = args.split(',').map(s => s.trim());
  if (parts.length !== (name === 'glOrtho' ? 6 : 4)) return null;
  if (parts.some(s => !/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?[fF]?$/.test(s))) return null;
  const values = parts.map(s => Number(s.replace(/[fF]$/, '')));
  const [left, right, bottom, top] = values;
  if (!values.every(Number.isFinite) || left === right || bottom === top) return null;
  return {left, right, bottom, top};
}

export function setupInspector(insert) {
  const button = $('inspectBtn'), panel = $('inspector'), picker = $('pointPicker');
  let bounds, pinned, request = 0, x = 0, y = 0, vertex, color;
  function sample() {
    request = 0;
    const canvas = $('canvas'), {width, height} = canvas;
    if (panel.hidden || !width || !height) return;
    x = clamp(x, width - 1);
    y = clamp(y, height - 1);
    picker.style.setProperty('--point-x', (x + 0.5) / width * 100 + '%');
    picker.style.setProperty('--point-y', (y + 0.5) / height * 100 + '%');
    let [a,b] = [x, height - 1 - y];
    if (bounds) {
      const {left,right,bottom,top} = bounds;
      // Snap to the nearest projection grid step, one step per program pixel.
      const round = n => Number(n.toPrecision(6));
      a = round(left + x / width * (right - left));
      b = round(top + y / height * (bottom - top));
    }
    $('pickedPoint').textContent = (bounds ? 'Ortho' : 'Pixel') + '  (' + a + ', ' + b + ')';
    vertex = 'glVertex2f(' + a + ', ' + b + ');';
    const rgb = Array.from(canvas.getContext('2d').getImageData(x, y, 1, 1).data.slice(0, 3));
    $('pointSwatch').style.backgroundColor = 'rgb(' + rgb.join(',') + ')';
    $('pointColor').textContent = 'RGB ' + rgb.join(', ');
    color = 'glColor3f(' + rgb.map(v => (v / 255).toFixed(3) + 'f').join(', ') + ');';
    $('insertVertex').title = bounds ? vertex : 'A literal 2D projection is required to insert a vertex.';
    $('insertColor').title = color;
  }
  function pin(value) {
    pinned = value;
    picker.classList.toggle('pinned', value);
    $('unpinBtn').disabled = !value;
    $('insertVertex').disabled = !value || !bounds;
    $('insertColor').disabled = !value;
    $('inspectHint').textContent = (value ? 'Point pinned. ' : 'Click or tap to pin. ') +
      (bounds ? 'Projection coordinates, before object transforms.' : 'Pixels from bottom left. Vertex insertion needs fixed 2D bounds.');
  }
  function toggle(open) {
    if (request) cancelAnimationFrame(request);
    request = 0;
    panel.hidden = picker.hidden = !open;
    button.setAttribute('aria-pressed', String(open));
    if (open) {
      const canvas = $('canvas');
      x = Math.floor(canvas.width / 2);
      y = Math.floor(canvas.height / 2);
      pin(false);
      sample();
      picker.focus({preventScroll:true});
    }
  }
  function point(event) {
    const rect = picker.getBoundingClientRect();
    const canvas = $('canvas');
    if (!rect.width || !rect.height) return;
    x = Math.floor((event.clientX - rect.left) * canvas.width / rect.width);
    y = Math.floor((event.clientY - rect.top) * canvas.height / rect.height);
  }
  button.onclick = () => toggle(panel.hidden);
  picker.onpointermove = event => {
    if (pinned || event.pointerType === 'touch') return;
    point(event);
    if (!request) request = requestAnimationFrame(sample);
  };
  picker.onpointerdown = event => {
    if (event.button !== 0) return;
    picker.focus({preventScroll:true});
    point(event);
    pin(true);
    if (!request) request = requestAnimationFrame(sample);
    event.preventDefault();
  };
  picker.onkeydown = event => {
    const steps = {ArrowLeft:[-1,0], ArrowRight:[1,0], ArrowUp:[0,-1], ArrowDown:[0,1]};
    if (event.key === 'Enter' || event.key === ' ') pin(!pinned);
    else if (steps[event.key]) {
      const [dx, dy] = steps[event.key], step = event.shiftKey ? 10 : 1;
      x += dx * step;
      y += dy * step;
      sample();
    } else return;
    event.preventDefault();
  };
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !panel.hidden && (event.target === picker || panel.contains(event.target))) {
      toggle(false);
      button.focus();
    }
  });
  $('unpinBtn').onclick = () => { pin(false); picker.focus(); };
  $('inspectDone').onclick = () => { toggle(false); button.focus(); };
  function use(kind) {
    if (request) { cancelAnimationFrame(request); sample(); }
    toggle(false);
    insert(kind === 'vertex' ? vertex : color);
  }
  $('insertVertex').onclick = () => use('vertex');
  $('insertColor').onclick = () => use('color');
  return {
    reset() { toggle(false); button.disabled = true; },
    ready(source) { bounds = orthoBounds(source); button.disabled = false; }
  };
}
