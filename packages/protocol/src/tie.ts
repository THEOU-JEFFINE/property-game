/** Exactly the same type (also tells readonly and optional apart). */
export type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
/** Each assignable to the other. Used where zod's inferred shape differs only cosmetically. */
export type Mutual<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
