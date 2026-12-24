// How a reaction emoji moves across the class. Normally it flies up from the bottom and grows. For someone
// who turned on "reduce motion" on their device it only fades in and out where it is, for the same time
// (the class removes a reaction after 2.5 s).
export interface ReactionMotion {
  initial: { opacity: number; y: number; x: string; scale: number };
  animate: { opacity: number[]; y: number; scale: number | number[] };
  transition: { duration: number; ease: "easeOut" | "linear" };
}

// Where a still reaction sits: above the class's buttons.
const STILL_Y = -120;

export function reactionMotion(reduceMotion: boolean, x: number): ReactionMotion {
  if (reduceMotion) {
    return {
      initial: { opacity: 0, y: STILL_Y, x: `${x}vw`, scale: 1 },
      animate: { opacity: [0, 1, 1, 0], y: STILL_Y, scale: 1 },
      transition: { duration: 2.5, ease: "linear" },
    };
  }
  return {
    initial: { opacity: 0, y: 150, x: `${x}vw`, scale: 0.5 },
    animate: { opacity: [0, 1, 1, 0], y: -500, scale: [0.5, 1.3, 1.3, 1] },
    transition: { duration: 2.5, ease: "easeOut" },
  };
}
