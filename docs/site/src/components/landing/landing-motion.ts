/**
 * Places everything on the landing page that follows the scroll position. It
 * writes how far each scene has come onto the scene as a CSS variable, which
 * the scene's classes turn into movement. It also decides which sections can
 * be held in the window, and when the header is see-through.
 *
 * An inline script runs a copy of this function until React has started, so the
 * page is right the first time it is drawn. The copy is the function's own
 * source, so nothing in here can come from outside it, not even an import.
 */
export function landingMotion(root: HTMLElement) {
  // The header, and a small gap below the content of a held section.
  const HEADER_AND_GAP = 92;

  const limit = (value: number) => Math.min(1, Math.max(0, value));
  const easeOut = (progress: number) => 1 - (1 - progress) ** 3;
  const easeInOut = (progress: number) =>
    progress < 0.5 ? 4 * progress ** 3 : 1 - (2 - 2 * progress) ** 3 / 2;

  // One `100svh`. Unlike `innerHeight`, it stays the same when a phone's
  // address bar hides during a scroll.
  const windowHeight = () =>
    Number.parseFloat(
      getComputedStyle(root).getPropertyValue("--landing-height")
    );

  // The progress of an element whose top is `top` away from the top of the
  // window. It starts at `from` window heights and takes `distance` of them.
  const enter = (top: number, height: number, from: number, distance: number) =>
    limit((from * height - top) / (distance * height));

  // The height of the box that stays in place while an element is held, which is
  // its first child. The browser can draw a frame before it has read that far.
  const boxHeight = (element: HTMLElement) =>
    (element.firstElementChild as HTMLElement | null)?.offsetHeight ?? 0;

  // Each scene's name in `data-scroll` is also the name of its CSS variable.
  const scenes: Record<
    string,
    (top: number, height: number, element: HTMLElement) => number
  > = {
    cards: (top, height) => easeInOut(enter(top, height, 0.8, 0.8)),
    // From the top of the page to halfway through the scroll that the opening
    // scene is held for. It has no slow start, so the first scroll shows.
    layers: (top, _height, element) => {
      const held = element.offsetHeight - boxHeight(element);
      const end = window.scrollY + top + held / 2;
      return Math.sin((limit(window.scrollY / end) * Math.PI) / 2);
    },
    // The part of that scroll in which the plate plays forward. The same part as
    // in `plate-timeline.tsx`.
    playback: (_top, _height, element) => {
      const scene = element.closest<HTMLElement>("[data-scroll=layers]");
      if (!scene) {
        return 1;
      }
      const held = scene.offsetHeight - boxHeight(scene);
      const position = -scene.getBoundingClientRect().top / held;
      return limit((position - 0.54) / 0.4);
    },
    statement: (top, height) => enter(top, height, 0.85, 0.6),
    files: (top, height) => easeInOut(enter(top, height, 0.85, 0.6)),
    ways: (top, height) => easeOut(enter(top, height, 1, 0.75)),
    stack: (top, height) => easeInOut(enter(top, height, 0.8, 0.6)),
    // It grows until its top is at the top of the window, like `cards`. It
    // shrinks over the same distance, once its end has come into the window.
    fill: (top, height, element) => {
      const end = top + element.offsetHeight;
      const left = limit((height - end) / (0.8 * height));
      return easeInOut(Math.min(enter(top, height, 0.8, 0.8), 1 - left));
    },
  };

  const findAll = (selector: string) =>
    Array.from(root.querySelectorAll<HTMLElement>(selector));

  /**
   * Finds out which sections fit the window. Content that is too tall is scaled
   * down: all of it in a wide window, and only its scene in a narrow one. If it
   * has to get too small for that, the section isn't held.
   */
  const fitHeldSections = (height: number) => {
    const isWide = window.matchMedia("(min-width: 941px)").matches;
    for (const section of findAll("[data-steps]")) {
      const content = section.querySelector<HTMLElement>("[data-held-content]");
      const scene = section.querySelector<HTMLElement>("[data-held-scene]");
      if (!(content && scene)) {
        continue;
      }
      // The content is measured with its held layout, at full size.
      section.style.removeProperty("--fit");
      section.dataset.held = "true";
      const scaled = isWide ? content : scene;
      const fixed = content.offsetHeight - scaled.offsetHeight;
      const fit = (height - HEADER_AND_GAP - fixed) / scaled.offsetHeight;
      if (fit >= (isWide ? 0.7 : 0.5)) {
        section.style.setProperty("--fit", String(Math.min(1, fit)));
      } else {
        delete section.dataset.held;
      }
    }
  };

  // The window that the sections were last fitted to.
  let fittedFor = "";

  /**
   * Reads the layout and returns a function that writes the changes. Reading
   * comes first for the whole page, so the browser lays it out once per frame.
   */
  const measure = () => {
    const height = windowHeight();
    const isLoading = document.readyState === "loading";
    const size = [window.innerWidth, height, document.fonts.status].join(" ");
    if (isLoading || size !== fittedFor) {
      fittedFor = isLoading ? "" : size;
      fitHeldSections(height);
    }

    const progress = findAll("[data-scroll]").map((element) => {
      const name = element.dataset.scroll as string;
      const { top } = element.getBoundingClientRect();
      return {
        element,
        name: `--${name}`,
        value: scenes[name](top, height, element).toFixed(4),
      };
    });

    // The header is see-through while the opening scene or the AI assistant
    // section is held, until its box starts to move.
    const isHeldBelow = findAll(
      "[data-scroll=layers], [data-clears-header][data-held]"
    ).some((element) => {
      const { bottom, top } = element.getBoundingClientRect();
      return top <= 1 && bottom >= boxHeight(element) - 1;
    });

    // The open source section isn't held. The header is see-through from when it
    // fills the window until its end is behind the header, unless the section is
    // taller than the window.
    const headerHeight = root.querySelector("header")?.offsetHeight ?? 0;
    const isFilledBelow = findAll(
      "[data-clears-header]:not([data-steps])"
    ).some((element) => {
      const { bottom, top } = element.getBoundingClientRect();
      const fits = element.offsetHeight <= window.innerHeight + 1;
      return fits && top <= 1 && bottom > headerHeight;
    });
    const isHeaderClear = isHeldBelow || isFilledBelow;

    return () => {
      for (const { element, name, value } of progress) {
        if (element.style.getPropertyValue(name) !== value) {
          element.style.setProperty(name, value);
        }
      }
      root.toggleAttribute("data-header-clear", isHeaderClear);
    };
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
      measure()();
    });
  };

  /** Puts back the finished page. */
  const turnOff = () => {
    fittedFor = "";
    keepPlace(() => {
      root.dataset.motion = "off";
      root.removeAttribute("data-header-clear");
      for (const element of findAll("[data-scroll]")) {
        element.style.removeProperty(`--${element.dataset.scroll}`);
      }
      for (const section of findAll("[data-steps]")) {
        section.style.removeProperty("--fit");
        section.dataset.held = "true";
      }
    });
  };

  return { measure, turnOff, turnOn };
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
      motion.measure()();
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
