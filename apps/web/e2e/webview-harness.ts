import { spawn, type Subprocess } from 'bun';
import { get as httpGet } from 'node:http';
import { createServer } from 'node:net';
import { resolve as resolvePath } from 'node:path';

export type LocatorStep =
  | Readonly<{
      kind: 'css';
      selector: string;
      hasText?: string;
      has?: readonly LocatorStep[];
    }>
  | Readonly<{
      kind: 'text';
      text: string;
      exact?: boolean;
      regexFlags?: string;
    }>
  | Readonly<{
      kind: 'role';
      role: string;
      name?: string;
      exact?: boolean;
    }>
  | Readonly<{ kind: 'label'; text: string; exact?: boolean }>
  | Readonly<{ kind: 'placeholder'; text: string }>
  | Readonly<{ kind: 'testid'; id: string }>
  | Readonly<{
      kind: 'filter';
      hasText?: string;
      has?: readonly LocatorStep[];
    }>
  | Readonly<{ kind: 'nth'; index: number }>;

export type LocatorOptions = Readonly<{
  hasText?: string;
  has?: WebViewLocator;
}>;

export type DialogSpec = Readonly<{
  promptText?: string;
  acceptConfirm?: boolean;
}>;

export type WebViewLocator = Readonly<{
  steps: readonly LocatorStep[];
  locator: (selector: string, options?: LocatorOptions) => WebViewLocator;
  getByRole: (
    role: string,
    options?: Readonly<{ name?: string; exact?: boolean }>,
  ) => WebViewLocator;
  getByLabel: (text: string, options?: Readonly<{ exact?: boolean }>) => WebViewLocator;
  getByPlaceholder: (text: string) => WebViewLocator;
  getByText: (text: string | RegExp) => WebViewLocator;
  getByTestId: (id: string) => WebViewLocator;
  filter: (options: LocatorOptions) => WebViewLocator;
  first: () => WebViewLocator;
  last: () => WebViewLocator;
  nth: (index: number) => WebViewLocator;
  count: () => Promise<number>;
  isVisible: () => Promise<boolean>;
  waitForVisible: (timeoutMs?: number) => Promise<void>;
  waitForHidden: (timeoutMs?: number) => Promise<void>;
  waitForAttached: (timeoutMs?: number) => Promise<void>;
  waitForCount: (expected: number, timeoutMs?: number) => Promise<void>;
  waitForText: (expected: string | RegExp, timeoutMs?: number) => Promise<void>;
  waitForAttribute: (name: string, expected: string | RegExp, timeoutMs?: number) => Promise<void>;
  textContent: () => Promise<string | null>;
  getAttribute: (name: string) => Promise<string | null>;
  evaluate: <T, A = undefined>(
    callback: (element: Element, argument: A) => T,
    argument?: A,
  ) => Promise<T>;
  click: () => Promise<void>;
  hover: () => Promise<void>;
  fill: (value: string) => Promise<void>;
  check: () => Promise<void>;
  selectOption: (option: string | Readonly<{ label: string }>) => Promise<void>;
}>;

export type WebViewPage = Readonly<{
  view: Bun.WebView;
  setDialogHandler: (spec: DialogSpec) => Promise<void>;
  goto: (path: string) => Promise<void>;
  reload: () => Promise<void>;
  url: () => string;
  currentUrl: () => Promise<string>;
  waitForUrl: (expected: string | RegExp, timeoutMs?: number) => Promise<void>;
  press: (
    key: Bun.WebView.VirtualKey | (string & {}),
    options?: Bun.WebView.PressOptions,
  ) => Promise<void>;
  evaluate: <T, A = undefined>(callback: (argument: A) => T, argument?: A) => Promise<T>;
  abortRequests: (urlPattern: string) => Promise<readonly string[]>;
  locator: (selector: string, options?: LocatorOptions) => WebViewLocator;
  getByRole: (
    role: string,
    options?: Readonly<{ name?: string; exact?: boolean }>,
  ) => WebViewLocator;
  getByLabel: (text: string, options?: Readonly<{ exact?: boolean }>) => WebViewLocator;
  getByPlaceholder: (text: string) => WebViewLocator;
  getByText: (text: string | RegExp) => WebViewLocator;
  getByTestId: (id: string) => WebViewLocator;
  close: () => void;
}>;

interface ServerState {
  port: number;
  proc: Subprocess;
  refs: number;
}

const serverHolder: {
  shared: ServerState | null;
  startPromise: Promise<ServerState> | null;
  exitRegistered: boolean;
} = {
  shared: null,
  startPromise: null,
  exitRegistered: false,
};

const getFreePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const probe = createServer();
    probe.on('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      if (address === null || typeof address === 'string') {
        reject(new Error('Could not determine a free port'));
        return;
      }
      probe.close(() => resolve(address.port));
    });
  });

const probeHttp = (url: string): Promise<boolean> =>
  new Promise((resolve) => {
    const request = httpGet(url, (response) => {
      response.resume();
      resolve((response.statusCode ?? 500) < 400);
    });
    request.on('error', () => resolve(false));
    request.setTimeout(1000, () => {
      request.destroy();
      resolve(false);
    });
  });

const waitForHttpReady = async (
  url: string,
  proc: Subprocess,
  timeoutMs = 30_000,
): Promise<void> => {
  const deadline = performance.now() + timeoutMs;
  const poll = async (): Promise<void> => {
    if (proc.exitCode !== null) {
      throw new Error(`Vite dev server exited early with code ${proc.exitCode}`);
    }
    if (await probeHttp(url)) {
      return;
    }
    if (performance.now() >= deadline) {
      throw new Error(`Timed out waiting for Vite dev server at ${url}`);
    }
    await Bun.sleep(100);
    return poll();
  };
  return poll();
};

const cleanupServer = (): void => {
  if (serverHolder.shared !== null) {
    serverHolder.shared.proc.kill();
    serverHolder.shared = null;
  }
  Bun.WebView.closeAll();
};

export async function acquireE2EServer(): Promise<string> {
  if (!serverHolder.exitRegistered) {
    serverHolder.exitRegistered = true;
    process.on('exit', cleanupServer);
  }
  if (serverHolder.shared !== null) {
    serverHolder.shared.refs += 1;
    return `http://localhost:${serverHolder.shared.port}`;
  }
  if (serverHolder.startPromise !== null) {
    const state = await serverHolder.startPromise;
    state.refs += 1;
    return `http://localhost:${state.port}`;
  }

  serverHolder.startPromise = (async () => {
    const port = process.env.CANOPY_E2E_PORT
      ? Number(process.env.CANOPY_E2E_PORT)
      : await getFreePort();
    const webDirectory = resolvePath(import.meta.dir, '..');
    const proc = spawn(
      ['bun', 'run', 'dev', '--host', '127.0.0.1', '--port', String(port), '--strictPort'],
      {
        cwd: webDirectory,
        env: {
          ...process.env,
          VITE_CANOPY_DEMO_SEED: 'true',
        },
        stdout: 'ignore',
        stderr: 'ignore',
      },
    );

    const baseUrl = `http://127.0.0.1:${port}`;
    await waitForHttpReady(baseUrl, proc).catch((error: unknown) => {
      proc.kill();
      throw error;
    });

    const state: ServerState = { port, proc, refs: 0 };
    serverHolder.shared = state;
    return state;
  })();

  return serverHolder.startPromise
    .then((state) => {
      state.refs += 1;
      return `http://localhost:${state.port}`;
    })
    .finally(() => {
      serverHolder.startPromise = null;
    });
}

export function releaseE2EServer(): void {
  if (serverHolder.shared === null) {
    return;
  }
  serverHolder.shared.refs -= 1;
  if (serverHolder.shared.refs <= 0) {
    cleanupServer();
  }
}

const createBackend = (): Bun.WebView.Backend =>
  process.platform === 'darwin'
    ? 'webkit'
    : {
        type: 'chrome',
        url: false,
        ...(process.env.BUN_CHROME_PATH !== undefined && {
          path: process.env.BUN_CHROME_PATH,
        }),
      };

// Browser-side locator resolution script serialized into `view.evaluate(...)`.
// Keeping it as a self-contained string avoids duplicating DOM traversal logic.
const RESOLVE_ELEMENTS_SOURCE = String.raw`(steps, rootElements) => {
  const isVisible = (el) => {
    if (!(el instanceof Element)) return false;
    const style = getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };

  const getAccessibleName = (el) => {
    const ariaLabel = el.getAttribute('aria-label');
    if (ariaLabel !== null) return ariaLabel.trim();
    const labelledBy = el.getAttribute('aria-labelledby');
    if (labelledBy) {
      const text = labelledBy
        .split(/\s+/)
        .map((id) => document.getElementById(id)?.textContent ?? '')
        .join(' ')
        .trim();
      if (text) return text;
    }
    return (el.textContent ?? '').replace(/\s+/g, ' ').trim();
  };

  const matchesText = (actual, expected, exact, regexFlags) => {
    const normalized = actual.replace(/\s+/g, ' ').trim();
    if (regexFlags !== undefined) return new RegExp(expected, regexFlags).test(normalized);
    if (exact) return normalized === expected;
    return normalized.toLowerCase().includes(expected.toLowerCase());
  };

  const getRoleSelector = (role) => {
    switch (role) {
      case 'heading': return 'h1,h2,h3,h4,h5,h6,[role="heading"]';
      case 'button': return 'button,input[type="button"],input[type="submit"],[role="button"]';
      case 'link': return 'a[href],[role="link"]';
      case 'dialog': return 'dialog,[role="dialog"]';
      case 'paragraph': return 'p,[role="paragraph"]';
      default: return '[role="' + role + '"]';
    }
  };

  const queryStep = (roots, step) => {
    const results = [];
    const pushUnique = (el) => {
      if (!results.includes(el)) results.push(el);
    };

    if (step.kind === 'filter') {
      for (const el of roots) {
        if (step.hasText !== undefined && !(el.textContent ?? '').includes(step.hasText)) continue;
        if (step.has !== undefined && runSteps(step.has, [el]).length === 0) continue;
        pushUnique(el);
      }
      return results;
    }

    if (step.kind === 'nth') {
      const idx = step.index < 0 ? roots.length + step.index : step.index;
      return idx >= 0 && idx < roots.length ? [roots[idx]] : [];
    }

    for (const root of roots) {
      if (step.kind === 'css') {
        for (const el of root.querySelectorAll(step.selector)) {
          if (step.hasText !== undefined && !(el.textContent ?? '').includes(step.hasText)) continue;
          if (step.has !== undefined && runSteps(step.has, [el]).length === 0) continue;
          pushUnique(el);
        }
      } else if (step.kind === 'testid') {
        for (const el of root.querySelectorAll('[data-testid="' + CSS.escape(step.id) + '"]')) {
          pushUnique(el);
        }
      } else if (step.kind === 'placeholder') {
        for (const el of root.querySelectorAll('[placeholder="' + CSS.escape(step.text) + '"]')) {
          pushUnique(el);
        }
      } else if (step.kind === 'role') {
        for (const el of root.querySelectorAll(getRoleSelector(step.role))) {
          if (step.name !== undefined && !matchesText(getAccessibleName(el), step.name, Boolean(step.exact))) {
            continue;
          }
          pushUnique(el);
        }
      } else if (step.kind === 'label') {
        for (const label of root.querySelectorAll('label')) {
          const labelText = (label.textContent ?? '').replace(/\s+/g, ' ').trim();
          if (!matchesText(labelText, step.text, Boolean(step.exact))) continue;
          const forId = label.getAttribute('for');
          const control = forId
            ? document.getElementById(forId)
            : label.querySelector('input,select,textarea');
          if (control) pushUnique(control);
        }
        for (const el of root.querySelectorAll('[aria-label]')) {
          const ariaLabel = el.getAttribute('aria-label') ?? '';
          if (matchesText(ariaLabel, step.text, Boolean(step.exact))) pushUnique(el);
        }
      } else if (step.kind === 'text') {
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
        let node = walker.nextNode();
        while (node) {
          if (node instanceof Element) {
            const directText = Array.from(node.childNodes)
              .filter((child) => child.nodeType === Node.TEXT_NODE)
              .map((child) => child.textContent ?? '')
              .join('')
              .trim();
            const fullText = (node.textContent ?? '').trim();
            if (matchesText(directText || fullText, step.text, Boolean(step.exact), step.regexFlags)) {
              const hasMatchingChild = Array.from(node.children).some((child) =>
                matchesText(child.textContent ?? '', step.text, Boolean(step.exact), step.regexFlags)
              );
              if (!hasMatchingChild) pushUnique(node);
            }
          }
          node = walker.nextNode();
        }
      }
    }
    return results;
  };

  const runSteps = (stepList, initialRoots) => {
    let current = initialRoots;
    for (const step of stepList) {
      current = queryStep(current, step);
    }
    return current;
  };

  return {
    elements: runSteps(steps, rootElements),
    isVisible,
  };
}`;

const pollUntil = async <T>(
  read: () => Promise<T>,
  predicate: (value: T) => boolean,
  message: string,
  timeoutMs: number,
): Promise<void> => {
  const deadline = performance.now() + timeoutMs;
  const check = async (): Promise<void> => {
    const value = await read();
    if (predicate(value)) {
      return;
    }
    if (performance.now() >= deadline) {
      throw new Error(message);
    }
    await Bun.sleep(50);
    return check();
  };
  return check();
};

const toTextStep = (text: string | RegExp): LocatorStep =>
  typeof text === 'string'
    ? { kind: 'text', text }
    : { kind: 'text', text: text.source, regexFlags: text.flags };

const toCssStep = (selector: string, options?: LocatorOptions): LocatorStep => {
  if (selector.startsWith('text=')) {
    return { kind: 'text', text: selector.slice(5) };
  }
  return {
    kind: 'css',
    selector,
    ...(options?.hasText !== undefined && { hasText: options.hasText }),
    ...(options?.has !== undefined && { has: options.has.steps }),
  };
};

type QueryRunner = <T>(functionBody: string, argument?: unknown) => Promise<T>;

const createQueryRunner =
  (view: Bun.WebView, steps: readonly LocatorStep[]): QueryRunner =>
  async <T>(functionBody: string, argument?: unknown): Promise<T> => {
    const script = `(() => {
      const resolve = ${RESOLVE_ELEMENTS_SOURCE};
      const { elements, isVisible } = resolve(${JSON.stringify(steps)}, [document]);
      ${functionBody}
    })()`;
    return view.evaluate<T>(
      argument === undefined ? script : `((arg) => ${script})(${JSON.stringify(argument)})`,
    );
  };

const createLocatorWaiters = (runQuery: QueryRunner, steps: readonly LocatorStep[]) => {
  const count = (): Promise<number> => runQuery<number>('return elements.length;');
  const isVisible = (): Promise<boolean> =>
    runQuery<boolean>('return elements.some((el) => isVisible(el));');
  const textContent = (): Promise<string | null> =>
    runQuery<string | null>('return elements[0]?.textContent ?? null;');
  const getAttribute = (name: string): Promise<string | null> =>
    runQuery<string | null>('return elements[0]?.getAttribute(arg) ?? null;', name);

  return {
    count,
    isVisible,
    textContent,
    getAttribute,
    waitForVisible: (timeoutMs = 10_000): Promise<void> =>
      pollUntil(
        isVisible,
        (visible) => visible,
        `Timed out waiting for locator to become visible: ${JSON.stringify(steps)}`,
        timeoutMs,
      ),
    waitForHidden: (timeoutMs = 10_000): Promise<void> =>
      pollUntil(
        isVisible,
        (visible) => !visible,
        `Timed out waiting for locator to become hidden: ${JSON.stringify(steps)}`,
        timeoutMs,
      ),
    waitForAttached: (timeoutMs = 10_000): Promise<void> =>
      pollUntil(
        count,
        (value) => value > 0,
        `Timed out waiting for locator to be attached: ${JSON.stringify(steps)}`,
        timeoutMs,
      ),
    waitForCount: (expected: number, timeoutMs = 10_000): Promise<void> =>
      pollUntil(
        count,
        (value) => value === expected,
        `Timed out waiting for locator count ${expected}: ${JSON.stringify(steps)}`,
        timeoutMs,
      ),
    waitForText: (expected: string | RegExp, timeoutMs = 10_000): Promise<void> =>
      pollUntil(
        textContent,
        (text) => {
          if (text === null) return false;
          return typeof expected === 'string' ? text.includes(expected) : expected.test(text);
        },
        `Timed out waiting for text ${String(expected)}: ${JSON.stringify(steps)}`,
        timeoutMs,
      ),
    waitForAttribute: (
      name: string,
      expected: string | RegExp,
      timeoutMs = 10_000,
    ): Promise<void> =>
      pollUntil(
        () => getAttribute(name),
        (value) => {
          if (value === null) return false;
          return typeof expected === 'string' ? value === expected : expected.test(value);
        },
        `Timed out waiting for attribute ${name}=${String(expected)}: ${JSON.stringify(steps)}`,
        timeoutMs,
      ),
  };
};

const createFillAction =
  (
    view: Bun.WebView,
    runQuery: QueryRunner,
    waitForVisible: (timeoutMs?: number) => Promise<void>,
    click: () => Promise<void>,
  ) =>
  async (value: string): Promise<void> => {
    await waitForVisible();
    const isContentEditable = await runQuery<boolean>(
      `const el = elements.find((candidate) => isVisible(candidate)) ?? elements[0];
       if (!el) throw new Error('Element not found for fill');
       return el instanceof HTMLElement && el.isContentEditable;`,
    );

    await click();
    if (isContentEditable) {
      await runQuery<undefined>(
        `const el = elements.find((candidate) => isVisible(candidate)) ?? elements[0];
         if (el instanceof HTMLElement) {
           el.focus();
           const selection = window.getSelection();
           const range = document.createRange();
           range.selectNodeContents(el);
           selection?.removeAllRanges();
           selection?.addRange(range);
           document.execCommand('delete');
         }`,
      );
    } else {
      await runQuery<undefined>(
        `const el = elements.find((candidate) => isVisible(candidate)) ?? elements[0];
         if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
           const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
           const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
           setter?.call(el, '');
           el.dispatchEvent(new Event('input', { bubbles: true }));
         }`,
      );
    }
    if (value.length > 0) {
      await view.type(value);
    }
  };

const createLocatorActions = (
  view: Bun.WebView,
  steps: readonly LocatorStep[],
  runQuery: QueryRunner,
  waitForVisible: (timeoutMs?: number) => Promise<void>,
  waitForAttached: (timeoutMs?: number) => Promise<void>,
) => {
  const click = async (): Promise<void> => {
    await waitForVisible();
    const clicked = await runQuery<boolean>(
      `const el = elements.find((candidate) => isVisible(candidate)) ?? elements[0];
       if (!el) return false;
       el.scrollIntoView({ block: 'center', behavior: 'instant' });
       if (el instanceof HTMLElement) {
         el.focus();
         el.click();
       } else {
         el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
       }
       return true;`,
    );
    if (!clicked) {
      throw new Error(`Could not locate element to click: ${JSON.stringify(steps)}`);
    }
  };

  const hover = async (): Promise<void> => {
    await waitForVisible();
    await runQuery<undefined>(
      `const el = elements.find((candidate) => isVisible(candidate)) ?? elements[0];
       if (!el) return;
       el.scrollIntoView({ block: 'center', behavior: 'instant' });
       el.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
       el.dispatchEvent(new MouseEvent('mouseenter', { bubbles: false }));`,
    );
  };

  const fill = createFillAction(view, runQuery, waitForVisible, click);

  const check = async (): Promise<void> => {
    await waitForVisible();
    const isChecked = await runQuery<boolean>(
      `const el = elements.find((candidate) => isVisible(candidate)) ?? elements[0];
       return el instanceof HTMLInputElement ? el.checked : false;`,
    );
    if (!isChecked) {
      await click();
    }
  };

  const selectOption = async (option: string | Readonly<{ label: string }>): Promise<void> => {
    await waitForVisible();
    const selected = await runQuery<boolean>(
      `const el = elements.find((candidate) => isVisible(candidate)) ?? elements[0];
       if (!(el instanceof HTMLSelectElement)) return false;
       const target = typeof arg === 'string'
         ? Array.from(el.options).find((o) => o.value === arg)
         : Array.from(el.options).find((o) => (o.textContent ?? '').trim() === arg.label);
       if (!target) return false;
       const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set;
       setter?.call(el, target.value);
       el.dispatchEvent(new Event('change', { bubbles: true }));
       return true;`,
      option,
    );
    if (!selected) {
      throw new Error(`Option ${JSON.stringify(option)} not found in select`);
    }
  };

  const evaluate = async <T, A = undefined>(
    callback: (element: Element, argument: A) => T,
    argument?: A,
  ): Promise<T> => {
    await waitForAttached();
    const script = `(() => {
      const resolve = ${RESOLVE_ELEMENTS_SOURCE};
      const { elements } = resolve(${JSON.stringify(steps)}, [document]);
      if (!elements[0]) throw new Error('Element not found');
      return (${callback.toString()})(elements[0], ${argument === undefined ? 'undefined' : JSON.stringify(argument)});
    })()`;
    return view.evaluate<T>(script);
  };

  return { click, hover, fill, check, selectOption, evaluate };
};

const createLocator = (view: Bun.WebView, steps: readonly LocatorStep[]): WebViewLocator => {
  const runQuery = createQueryRunner(view, steps);
  const waiters = createLocatorWaiters(runQuery, steps);
  const actions = createLocatorActions(
    view,
    steps,
    runQuery,
    waiters.waitForVisible,
    waiters.waitForAttached,
  );

  return {
    steps,
    locator: (selector, options) => createLocator(view, [...steps, toCssStep(selector, options)]),
    getByRole: (role, options) =>
      createLocator(view, [
        ...steps,
        {
          kind: 'role',
          role,
          ...(options?.name !== undefined && { name: options.name }),
          ...(options?.exact !== undefined && { exact: options.exact }),
        },
      ]),
    getByLabel: (text, options) =>
      createLocator(view, [
        ...steps,
        {
          kind: 'label',
          text,
          ...(options?.exact !== undefined && { exact: options.exact }),
        },
      ]),
    getByPlaceholder: (text) => createLocator(view, [...steps, { kind: 'placeholder', text }]),
    getByText: (text) => createLocator(view, [...steps, toTextStep(text)]),
    getByTestId: (id) => createLocator(view, [...steps, { kind: 'testid', id }]),
    filter: (options) =>
      createLocator(view, [
        ...steps,
        {
          kind: 'filter',
          ...(options.hasText !== undefined && { hasText: options.hasText }),
          ...(options.has !== undefined && { has: options.has.steps }),
        },
      ]),
    first: () => createLocator(view, [...steps, { kind: 'nth', index: 0 }]),
    last: () => createLocator(view, [...steps, { kind: 'nth', index: -1 }]),
    nth: (index) => createLocator(view, [...steps, { kind: 'nth', index }]),
    ...waiters,
    ...actions,
  };
};

const abortRequestsOnView = async (
  view: Bun.WebView,
  urlPattern: string,
): Promise<readonly string[]> => {
  const abortedUrls: string[] = [];
  await view.navigate('about:blank');
  await view.cdp('Fetch.enable', {
    patterns: [{ urlPattern }],
  });
  view.addEventListener('Fetch.requestPaused', (event) => {
    if (!('data' in event) || typeof event.data !== 'object' || event.data === null) {
      return;
    }
    const data = event.data;
    if (
      !('requestId' in data) ||
      typeof data.requestId !== 'string' ||
      !('request' in data) ||
      typeof data.request !== 'object' ||
      data.request === null ||
      !('url' in data.request) ||
      typeof data.request.url !== 'string'
    ) {
      return;
    }
    abortedUrls.push(data.request.url);
    void view.cdp('Fetch.failRequest', {
      requestId: data.requestId,
      errorReason: 'Failed',
    });
  });
  return abortedUrls;
};

const createPage = (baseUrl: string): WebViewPage => {
  const view = new Bun.WebView({
    width: 1280,
    height: 800,
    backend: createBackend(),
  });
  const dialogState: { spec: DialogSpec | null } = { spec: null };

  const applyDialogHandler = async (): Promise<void> => {
    if (dialogState.spec === null) return;
    await view.evaluate(
      `(() => {
        const spec = ${JSON.stringify(dialogState.spec)};
        window.prompt = () => spec.promptText ?? null;
        window.confirm = () => spec.acceptConfirm ?? true;
      })()`,
    );
  };

  const currentUrl = (): Promise<string> => view.evaluate<string>('window.location.href');

  return {
    view,
    setDialogHandler: async (spec) => {
      dialogState.spec = spec;
      if (view.url) {
        await applyDialogHandler();
      }
    },
    goto: async (path) => {
      const targetUrl =
        path.startsWith('http') || path.startsWith('about:') ? path : `${baseUrl}${path}`;
      await view.navigate(targetUrl);
      await applyDialogHandler();
    },
    reload: async () => {
      await view.reload();
      await applyDialogHandler();
    },
    url: () => view.url,
    currentUrl,
    waitForUrl: async (expected, timeoutMs = 10_000) => {
      const target =
        typeof expected === 'string'
          ? expected.startsWith('http')
            ? expected
            : `${baseUrl}${expected}`
          : expected;
      await pollUntil(
        currentUrl,
        (href) => (typeof target === 'string' ? href === target : target.test(href)),
        `Timed out waiting for URL ${String(expected)}`,
        timeoutMs,
      );
    },
    press: (key, options) => view.press(key, options),
    evaluate: <T, A = undefined>(callback: (argument: A) => T, argument?: A): Promise<T> => {
      const script =
        argument === undefined
          ? `(${callback.toString()})()`
          : `(${callback.toString()})(${JSON.stringify(argument)})`;
      return view.evaluate<T>(script);
    },
    abortRequests: (urlPattern) => abortRequestsOnView(view, urlPattern),
    locator: (selector, options) => createLocator(view, [toCssStep(selector, options)]),
    getByRole: (role, options) =>
      createLocator(view, [
        {
          kind: 'role',
          role,
          ...(options?.name !== undefined && { name: options.name }),
          ...(options?.exact !== undefined && { exact: options.exact }),
        },
      ]),
    getByLabel: (text, options) =>
      createLocator(view, [
        {
          kind: 'label',
          text,
          ...(options?.exact !== undefined && { exact: options.exact }),
        },
      ]),
    getByPlaceholder: (text) => createLocator(view, [{ kind: 'placeholder', text }]),
    getByText: (text) => createLocator(view, [toTextStep(text)]),
    getByTestId: (id) => createLocator(view, [{ kind: 'testid', id }]),
    close: () => view.close(),
  };
};

export async function runWithPage(callback: (page: WebViewPage) => Promise<void>): Promise<void> {
  const baseUrl = await acquireE2EServer();
  const page = createPage(baseUrl);
  return callback(page).finally(() => {
    page.close();
    releaseE2EServer();
  });
}
