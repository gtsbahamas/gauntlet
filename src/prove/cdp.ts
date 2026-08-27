/**
 * A Chrome driver over the DevTools Protocol.
 *
 * Zero new dependencies, which is the whole reason it is CDP and not a browser
 * automation library: CDP is a WebSocket carrying JSON, and Node has both. The
 * price is that Chrome must already be listening —
 *
 *     chrome --remote-debugging-port=9222
 *
 * — which is a deliberate trade. Gauntlet does not launch, install, or manage a
 * browser. Someone who already has one running (a developer, a CI image with
 * headless Chrome, a cmux session) points this at it. The same BYO shape as the
 * reviewer backends, for the same reason: a review harness that drags a 300MB
 * dependency behind it is one a governed environment cannot approve.
 */
import { DriverError, type UiDriver } from './driver.js';

interface CdpTarget {
  id: string;
  type: string;
  url: string;
  webSocketDebuggerUrl?: string;
}

interface CdpMessage {
  id?: number;
  method?: string;
  result?: { result?: { value?: unknown; type?: string }; exceptionDetails?: { text?: string } };
  error?: { message?: string };
  params?: unknown;
}

export interface CdpOptions {
  /** Where Chrome's DevTools endpoint is listening. */
  endpoint?: string;
  /** How long any single CDP command may take. */
  timeoutMs?: number;
}

const DEFAULT_ENDPOINT = 'http://127.0.0.1:9222';

/**
 * Kept in step with the sweep's own selector on purpose: settling is judged on
 * the same thing the sweep is about to count, so "the page stopped changing"
 * means "the set of pressable things stopped changing".
 */
const AFFORDANCE_PROBE =
  'button, a[href], [role=button], [role=tab], [role=menuitem], [role=switch], [role=checkbox], summary, [onclick]';

export class CdpDriver implements UiDriver {
  readonly name = 'cdp';
  private ws: WebSocket | undefined;
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (m: CdpMessage) => void; reject: (e: Error) => void }>();
  private readonly endpoint: string;
  private readonly timeoutMs: number;

  constructor(opts: CdpOptions = {}) {
    this.endpoint = (opts.endpoint ?? DEFAULT_ENDPOINT).replace(/\/+$/, '');
    this.timeoutMs = opts.timeoutMs ?? 30_000;
  }

  /**
   * Node exposes `WebSocket` globally from 21 onward; 20 has it behind a flag.
   * Gauntlet's engines field says >=20, so this is checked rather than assumed —
   * a TypeError deep inside a sweep is a much worse way to learn it.
   */
  static assertAvailable(): void {
    if (typeof WebSocket === 'undefined') {
      throw new DriverError(
        'the cdp driver needs a global WebSocket, which Node provides from v21 (v20 requires ' +
          '--experimental-websocket). Upgrade Node, pass that flag, or use a command driver instead.',
      );
    }
  }

  private async connect(): Promise<WebSocket> {
    if (this.ws !== undefined) return this.ws;
    CdpDriver.assertAvailable();

    let targets: CdpTarget[];
    try {
      const res = await fetch(`${this.endpoint}/json/list`);
      targets = (await res.json()) as CdpTarget[];
    } catch (err) {
      throw new DriverError(
        `no Chrome DevTools endpoint at ${this.endpoint}: ${(err as Error).message}. ` +
          'Start Chrome with --remote-debugging-port=9222, or point prove.cdpEndpoint elsewhere.',
      );
    }

    const page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl !== undefined);
    if (page?.webSocketDebuggerUrl === undefined) {
      throw new DriverError(
        `Chrome at ${this.endpoint} has no attachable page target; open a tab first`,
      );
    }

    const ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new DriverError('timed out connecting to Chrome')), this.timeoutMs);
      ws.addEventListener('open', () => {
        clearTimeout(t);
        resolve();
      });
      ws.addEventListener('error', () => {
        clearTimeout(t);
        reject(new DriverError(`could not open a CDP socket to ${page.webSocketDebuggerUrl}`));
      });
    });

    ws.addEventListener('message', (ev) => {
      let msg: CdpMessage;
      try {
        msg = JSON.parse(String((ev as MessageEvent).data)) as CdpMessage;
      } catch {
        return;
      }
      if (msg.id === undefined) return;
      const waiter = this.pending.get(msg.id);
      if (waiter === undefined) return;
      this.pending.delete(msg.id);
      waiter.resolve(msg);
    });

    this.ws = ws;
    await this.send('Page.enable', {});
    await this.send('Runtime.enable', {});
    return ws;
  }

  private async send(method: string, params: Record<string, unknown>): Promise<CdpMessage> {
    const ws = await this.connect();
    const id = this.nextId++;
    const reply = new Promise<CdpMessage>((resolve, reject) => {
      const t = setTimeout(() => {
        this.pending.delete(id);
        reject(new DriverError(`CDP ${method} did not answer within ${this.timeoutMs}ms`));
      }, this.timeoutMs);
      this.pending.set(id, {
        resolve: (m) => {
          clearTimeout(t);
          resolve(m);
        },
        reject: (e) => {
          clearTimeout(t);
          reject(e);
        },
      });
    });
    ws.send(JSON.stringify({ id, method, params }));
    const msg = await reply;
    if (msg.error !== undefined) {
      throw new DriverError(`CDP ${method} failed: ${msg.error.message ?? 'unknown error'}`);
    }
    return msg;
  }

  async goto(url: string): Promise<void> {
    await this.send('Page.navigate', { url });
    await this.waitForSettle(url);
  }

  /**
   * Wait for the DOM to stop changing, not for `readyState`.
   *
   * `readyState === 'complete'` is worthless on a client-rendered app and the
   * failure it causes is the worst one available: the sweep runs against an
   * empty document, finds no affordances, and reports every affordance
   * accounted for. Measured on brazilnut.ai 2026-08-26 — at the moment
   * readyState said "complete" the page had 0 affordances and 22 bytes of text;
   * three seconds later it had 34 affordances and 2,670 bytes.
   *
   * Server-rendered pages hide this completely, which is why seatrial.io never
   * showed it. Settle on the numbers instead: same affordance count and same
   * text length across consecutive samples.
   */
  private async waitForSettle(url: string): Promise<void> {
    const deadline = Date.now() + this.timeoutMs;
    let last = '';
    let stable = 0;

    for (;;) {
      const state = await this.evaluate<{ ready: string; sig: string; href: string }>(
        `(function(){return {
           ready: document.readyState,
           href: location.href,
           sig: (document.body ? document.body.innerText.length : 0) + ':' +
                document.querySelectorAll(${JSON.stringify(AFFORDANCE_PROBE)}).length
         };})()`,
      );

      if (state.ready !== 'loading' && state.href !== 'about:blank') {
        if (state.sig === last) {
          stable++;
          // Three matching samples ~360ms apart. Two is not enough: a lazy
          // section can land between the first pair and still be missed.
          if (stable >= 3) return;
        } else {
          stable = 0;
          last = state.sig;
        }
      }

      if (Date.now() > deadline) {
        throw new DriverError(
          `page never settled within ${this.timeoutMs}ms: ${url} (last signature ${last || 'none'})`,
        );
      }
      await new Promise((r) => setTimeout(r, 120));
    }
  }

  async evaluate<T>(expression: string): Promise<T> {
    const msg = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    const details = msg.result?.exceptionDetails;
    if (details !== undefined) {
      throw new DriverError(`page threw while evaluating a probe: ${details.text ?? 'unknown'}`);
    }
    return msg.result?.result?.value as T;
  }

  /**
   * A real click at the element's centre, dispatched through the input pipeline
   * rather than as a synthetic DOM event: `dispatchEvent` does not focus the
   * control and misses widgets that activate on mousedown.
   */
  async click(selector: string): Promise<void> {
    const point = await this.evaluate<{ x: number; y: number } | null>(
      `(function(s){var e=document.querySelector(s); if(!e) return null;
        e.scrollIntoView({block:'center',inline:'center'});
        var r=e.getBoundingClientRect();
        if (r.width<=0||r.height<=0) return null;
        return {x:Math.round(r.left+r.width/2), y:Math.round(r.top+r.height/2)};})(${JSON.stringify(selector)})`,
    );
    if (point === null) {
      throw new DriverError(`no clickable element for ${selector}`);
    }
    const base = { x: point.x, y: point.y, button: 'left', clickCount: 1 };
    await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...base });
    await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...base });
    await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...base });
    // Let a frame render before anything measures.
    await new Promise((r) => setTimeout(r, 120));
  }

  close(): Promise<void> {
    this.ws?.close();
    this.ws = undefined;
    return Promise.resolve();
  }
}
