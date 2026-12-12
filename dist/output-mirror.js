const channel = 'gllab-output-v1';
function validInput(event) {
  if (!event || typeof event !== 'object') return false;
  if (event.type === 'menu') return Number.isInteger(event.menu) && Number.isInteger(event.value);
  if (event.type === 'menuOpen') return Number.isInteger(event.menu) && Number.isFinite(event.x) && Number.isFinite(event.y);
  if (!['mouse', 'motion', 'passive', 'keydown', 'keyup', 'wheel', 'entry'].includes(event.type)) return false;
  if (!Number.isFinite(event.x) || !Number.isFinite(event.y) || !Number.isInteger(event.modifiers) || event.modifiers < 0 || event.modifiers > 15) return false;
  if (event.type === 'entry') return [0,1].includes(event.state);
  if (event.type === 'wheel') return Number.isFinite(event.deltaY) && (event.deltaX === undefined || Number.isFinite(event.deltaX)) && (event.deltaMode === undefined || [0,1,2].includes(event.deltaMode));
  if (event.buttons !== undefined && (!Number.isInteger(event.buttons) || event.buttons < 0 || event.buttons > 31)) return false;
  if (event.type === 'mouse') return Number.isInteger(event.button) && event.button >= 0 && event.button <= 4 && [0, 1].includes(event.state);
  if (event.type === 'keydown' || event.type === 'keyup') return typeof event.key === 'string' && event.key.length <= 100 && (event.code === undefined || typeof event.code === 'string' && event.code.length <= 100) && (event.repeat === undefined || typeof event.repeat === 'boolean');
  return true;
}
export class OutputMirror {
  constructor({state, capture, input, stop, blocked, revision}) {
    Object.assign(this, {state, capture, input, stop, blocked, revision});
    this.popup = null; this.ready = false; this.session = ''; this.capturing = false;
    this.lastState = null;
    this.lastFrame = null;
    this.waitingForFrame = false;
    window.addEventListener('message', event => this.receive(event));
    window.addEventListener('pagehide', event => {
      this.send('disconnected', {message: event.persisted ? 'Editor suspended. Return to the editor to continue.' : 'Editor closed. Open the workspace to run again.'});
    });
    window.addEventListener('pageshow', () => this.update());
  }
  open() {
    if (this.popup && !this.popup.closed) {this.popup.focus(); this.update(); return;}
    this.session = crypto.randomUUID(); this.ready = false;
    const url = new URL('./output.html?v=10', import.meta.url); url.hash = new URLSearchParams({session: this.session});
    this.popup = window.open(url.href, '_blank');
    if (!this.popup) this.blocked();
  }
  send(type, extra = {}, transfer = []) {
    if (!this.popup || this.popup.closed) {this.ready = false; return;}
    this.popup.postMessage({channel, session: this.session, type, ...extra}, location.origin, transfer);
  }
  update() {
    if (!this.ready) return;
    if (!this.popup || this.popup.closed) {this.ready = false; return;}
    const state = this.state();
    if (!this.lastState || Object.keys(state).some(key => state[key] !== this.lastState[key])) {
      this.send('state', {state});
      this.lastState = state;
    }
  }
  menu(menu) {if (this.ready) this.send('menu', {menu});}
  frameReady() {
    if (!this.waitingForFrame || !this.ready || this.capturing) return;
    this.waitingForFrame = false;
    this.update();
    this.frame();
  }
  async frame() {
    if (!this.ready) return;
    if (this.capturing) { this.waitingForFrame = true; return; }
    const popup = this.popup, session = this.session, state = this.lastState || this.state();
    const {generation} = state;
    // Hold the outstanding request while the scene is static. The next
    // actual drawing wakes the pop-out, without polling for unchanged pixels.
    const revision = this.revision?.();
    if (state.hasFrame === false || (revision != null && this.lastFrame === revision)) {
      if (revision != null) this.waitingForFrame = true;
      else this.send('no-frame');
      return;
    }
    this.capturing = true;
    let image;
    try {
      image = await this.capture();
      if (!image || popup !== this.popup || session !== this.session || !this.ready || generation !== this.state().generation) {
        this.send('no-frame');
        return;
      }
      if (image instanceof Blob) this.send('frame', {blob:image, generation});
      else this.send('frame', {bitmap:image, generation}, [image]);
      this.lastFrame = revision;
    } catch {this.send('no-frame');}
    finally {image?.close?.(); this.capturing = false; this.frameReady();}
  }
  receive({origin, source, data}) {
    if (origin !== location.origin || source !== this.popup || !data || data.channel !== channel || data.session !== this.session) return;
    if (data.type === 'ready') {this.ready = true; this.waitingForFrame = false; this.lastState = this.lastFrame = null; this.update();}
    else if (data.type === 'request-frame') {this.update(); this.frame();}
    else if (data.type === 'heartbeat') this.update();
    else if (data.type === 'input' && validInput(data.event)) this.input(data.event);
    else if (data.type === 'stop') {this.stop(); this.update();}
    else if (data.type === 'closed') {this.ready = this.waitingForFrame = false; this.popup = null;}
  }
}
