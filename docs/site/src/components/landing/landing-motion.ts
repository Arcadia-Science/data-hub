/**
 * Moves the landing page as the reader scrolls. The page itself always scrolls
 * freely. Most scenes play by themselves, over a fixed time: this adds
 * `data-played` to a scene once the reader has scrolled to it, and the scene's
 * classes do the rest. Only the bright sections follow the scroll position,
 * while they grow to fill the window and shrink again. This also decides what
 * the header looks like in front of them.
 *
 * An inline script runs a copy of this function until React has started, so the
 * page is right the first time it is drawn. The copy is the function's own
 * source, so nothing in here can come from outside it, not even an import.
 */
export function landingMotion(root: HTMLElement) {
  const limit = (value: number) => Math.min(1, Math.max(0, value));
  const easeInOut = (progress: number) =>
    progress < 0.5 ? 4 * progress ** 3 : 1 - (2 - 2 * progress) ** 3 / 2;

  // One `100svh`. Unlike `innerHeight`, it stays the same when a phone's
  // address bar hides during a scroll.
  const windowHeight = () =>
    Number.parseFloat(
      getComputedStyle(root).getPropertyValue("--landing-height")
    );

  // How far a section has grown, from 0 to 1. It starts when its top is 80% down
  // the window, and is done when its top is at the top of the window.
  const grow = (top: number, height: number) =>
    limit((0.8 * height - top) / (0.8 * height));

  // Each name in `data-scroll` is also the name of a CSS variable.
  const followers: Record<
    string,
    (top: number, height: number, element: HTMLElement) => number
  > = {
    // The opening scene. The next section covers it, so it doesn't shrink. While
    // its cards grow, the run page moves to its place at a steady pace.
    approach: (top, height) => grow(top, height),
    cards: (top, height) => easeInOut(grow(top, height)),
    // Shrinks over the same distance, once its end has come into the window.
    fill: (top, height, element) => {
      const end = top + element.offsetHeight;
      const left = limit((height - end) / (0.8 * height));
      return easeInOut(Math.min(grow(top, height), 1 - left));
    },
  };

  const findAll = (selector: string) =>
    Array.from(root.querySelectorAll<HTMLElement>(selector));

  // How far an element is below the top of the window, before any movement. A
  // card that has yet to rise is drawn lower than that.
  const layoutTop = (element: HTMLElement) => {
    let top = -window.scrollY;
    let box: HTMLElement | null = element;
    while (box) {
      top += box.offsetTop;
      box = box.offsetParent as HTMLElement | null;
    }
    return top;
  };

  /**
   * Places everything for the current scroll position. All reads come before all
   * writes, so the browser lays out the page once.
   */
  const place = () => {
    const height = windowHeight();

    const progress = findAll("[data-scroll]").map((element) => {
      const name = element.dataset.scroll as string;
      const { top } = element.getBoundingClientRect();
      return {
        element,
        name: `--${name}`,
        value: followers[name](top, height, element).toFixed(4),
      };
    });

    // `data-plays` is how far down the window a scene's top is when it starts,
    // as a part of the window's height. Nothing starts before the first scroll.
    const reached =
      window.scrollY > 0
        ? findAll("[data-plays]:not([data-played])").filter(
            (element) =>
              layoutTop(element) < Number(element.dataset.plays) * height
          )
        : [];

    // The header has the color of the bright section behind it, for as long as
    // that fills the window. The opening scene does until its end is behind the
    // header, because it doesn't shrink.
    const headerHeight = root.querySelector("header")?.offsetHeight ?? 0;
    const headerColor = findAll("[data-header-color]").find((element) => {
      const { bottom, top } = element.getBoundingClientRect();
      const shrinks = element.dataset.scroll === "fill";
      return top <= 1 && bottom > (shrinks ? height - 1 : headerHeight);
    })?.dataset.headerColor;

    for (const { element, name, value } of progress) {
      if (element.style.getPropertyValue(name) !== value) {
        element.style.setProperty(name, value);
      }
    }
    for (const element of reached) {
      element.toggleAttribute("data-played", true);
    }
    if (headerColor) {
      root.style.setProperty("--header-color", headerColor);
    } else {
      root.style.removeProperty("--header-color");
    }
  };

  /**
   * Changes the height of the page without moving the section that the reader is
   * looking at. If that section gets shorter, its end stays in the window.
   */
  const keepPlace = (change: () => void) => {
    const section = findAll("main > *").find(
      (element) =>
        element.getBoundingClientRect().bottom > window.innerHeight / 2
    );
    const before = section?.getBoundingClientRect();
    change();
    if (section && before) {
      const { height, top } = section.getBoundingClientRect();
      const bottom = Math.min(before.bottom, window.innerHeight);
      const moved = top - Math.max(before.top, bottom - height);
      if (moved !== 0) {
        window.scrollBy({ behavior: "instant", top: moved });
      }
    }
  };

  const turnOn = (state: "on" | "waiting") => {
    keepPlace(() => {
      root.dataset.motion = state;
      place();
    });
  };

  /** Puts back the finished page. */
  const turnOff = () => {
    keepPlace(() => {
      root.dataset.motion = "off";
      root.style.removeProperty("--header-color");
      for (const element of findAll("[data-scroll]")) {
        element.style.removeProperty(`--${element.dataset.scroll}`);
      }
    });
  };

  return { place, turnOff, turnOn };
}

/**
 * The inline script. It turns on the motion before the page is first drawn, and
 * places it before every frame until React takes over by setting `data-motion`
 * to "on". Like `landingMotion`, it can't use anything from outside it.
 */
export function startLandingMotion(
  root: HTMLElement,
  createMotion: typeof landingMotion
) {
  if (!window.matchMedia("(prefers-reduced-motion: no-preference)").matches) {
    return;
  }
  const motion = createMotion(root);
  const isWaiting = () => root.dataset.motion === "waiting";
  const placeEveryFrame = () => {
    if (isWaiting()) {
      motion.place();
      requestAnimationFrame(placeEveryFrame);
    }
  };
  motion.turnOn("waiting");
  requestAnimationFrame(placeEveryFrame);

  // Without React the steps can't change. If it hasn't started three seconds
  // after everything has loaded, a script has failed, so show the finished page.
  window.addEventListener("load", () => {
    setTimeout(() => {
      if (isWaiting()) {
        motion.turnOff();
      }
    }, 3000);
  });
}
