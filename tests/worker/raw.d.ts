/** Vite `?raw` imports (fixture files as strings). A script file, so this is an ambient declaration. */
declare module '*?raw' {
  const text: string;
  export default text;
}
