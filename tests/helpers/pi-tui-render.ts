import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TUI, type Component, type Terminal } from "@earendil-works/pi-tui";

class NoopTerminal implements Terminal {
  readonly kittyProtocolActive = false;

  constructor(
    readonly columns: number,
    readonly rows: number,
  ) {}

  start(): void {}
  stop(): void {}
  async drainInput(): Promise<void> {}
  write(): void {}
  moveBy(): void {}
  hideCursor(): void {}
  showCursor(): void {}
  clearLine(): void {}
  clearFromCursor(): void {}
  clearScreen(): void {}
  setTitle(): void {}
  setProgress(): void {}
}

/**
 * Pass a component through the real Pi TUI renderer so it enforces the same
 * viewport-width contract as the host, including the thrown overflow error.
 */
export function assertPiTuiAccepts(component: Component, width: number, height = 30): void {
  const tui = new TUI(new NoopTerminal(width, height));
  let lines = ["."];
  tui.addChild({
    render: () => lines,
    invalidate: () => {},
  });
  // TUI.doRender is private in its declaration; this helper calls the real
  // renderer so viewport overflow throws exactly as it does in Pi.
  const renderer = tui as unknown as { doRender(): void };
  const previousHome = process.env.HOME;
  const previousProfile = process.env.USERPROFILE;
  const tempHome = mkdtempSync(join(tmpdir(), "pi-tui-oracle-"));
  process.env.HOME = tempHome;
  process.env.USERPROFILE = tempHome;
  try {
    renderer.doRender();
    lines = ["..", ...component.render(width)];
    renderer.doRender();
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousProfile;
    rmSync(tempHome, { recursive: true, force: true });
  }
}
