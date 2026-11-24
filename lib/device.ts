import { platform } from "nsh";

export const isTablet = platform.idiom === "pad";
