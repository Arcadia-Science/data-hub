// People from the web app's seed data, `web/lib/db/seed.ts`. The colors are
// from `AVATAR_PALETTE` in `web/lib/avatar-color.ts`. The app picks one from
// the user's ID, and seeded IDs are random, so these are fixed picks.

export interface Person {
  /** Avatar colors in the light theme. */
  avatar: string;
  /** Avatar colors in the dark theme. */
  avatarDark: string;
  initials: string;
  name: string;
}

export const alice: Person = {
  avatar: "bg-rose-200 text-rose-900",
  avatarDark: "dark:bg-rose-800 dark:text-rose-100",
  initials: "AZ",
  name: "Alice Zimmerman",
};

export const bob: Person = {
  avatar: "bg-fuchsia-200 text-fuchsia-900",
  avatarDark: "dark:bg-fuchsia-800 dark:text-fuchsia-100",
  initials: "BY",
  name: "Bob Young",
};

export const carol: Person = {
  avatar: "bg-orange-200 text-orange-900",
  avatarDark: "dark:bg-orange-800 dark:text-orange-100",
  initials: "CX",
  name: "Carol Xu",
};

export const emma: Person = {
  avatar: "bg-blue-200 text-blue-900",
  avatarDark: "dark:bg-blue-800 dark:text-blue-100",
  initials: "EV",
  name: "Emma Vargas",
};

export const grace: Person = {
  avatar: "bg-teal-200 text-teal-900",
  avatarDark: "dark:bg-teal-800 dark:text-teal-100",
  initials: "GT",
  name: "Grace Torres",
};

export const zoe: Person = {
  avatar: "bg-blue-200 text-blue-900",
  avatarDark: "dark:bg-blue-800 dark:text-blue-100",
  initials: "ZA",
  name: "Zoe Anderson",
};
