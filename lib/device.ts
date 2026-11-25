import { platform } from "nsh";

export const isTablet = platform.idiom === "pad";

export const POSTER_COLUMNS = isTablet ? 6 : 3;
