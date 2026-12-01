/**
 * The look of an amber warning bar. Text and focus ring are dark: white on
 * amber-500 is about 2.1:1, below WCAG AA's 4.5:1 (#1300), and the app's
 * default focus ring, half-transparent orange, all but vanishes on it.
 * `opacity-100` keeps a faded dismiss button's ring at full strength.
 */
export const AMBER_BAR =
  "bg-amber-500 text-amber-950 [&_:focus-visible]:outline-2 [&_:focus-visible]:outline-amber-950 [&_:focus-visible]:opacity-100";
