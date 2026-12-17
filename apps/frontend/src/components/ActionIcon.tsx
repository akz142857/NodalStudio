import type { ReactNode } from "react";

const documentOutline = <path d="M13.5 3.5H7A1.5 1.5 0 0 0 5.5 5v14A1.5 1.5 0 0 0 7 20.5h10A1.5 1.5 0 0 0 18.5 19V8.5Zm0 0v5h5" />;
const sidebarOutline = <rect x="3.5" y="4.5" width="17" height="15" rx="2.5" />;

const paths = {
  key: <><circle cx="15" cy="9" r="4.5" /><path d="M11.8 12.2 5 19m1.5-1.5L9 20m.5-5.5 2 2" /></>,
  extensions: <><rect x="3.5" y="3.5" width="7" height="7" rx="1.5" /><rect x="3.5" y="14" width="7" height="7" rx="1.5" /><rect x="14" y="14" width="7" height="7" rx="1.5" /><path d="m17.5 2.5 4.5 4.5-4.5 4.5L13 7Z" /></>,
  map: <><rect x="3" y="3" width="18" height="18" rx="2" /><rect x="6" y="7" width="8" height="6" rx="1" /><path d="M17 6h1m-1 4h1M6 17h3m4 0h5" /></>,
  table: <><rect x="3" y="3" width="18" height="18" rx="2" /><path d="M3 9h18M9 9v12" /></>,
  list: <path d="M8.5 6.5h11M8.5 12h11M8.5 17.5h11M4.5 6.5h.01M4.5 12h.01M4.5 17.5h.01" />,
  function: <path d="M15 4h-2a3 3 0 0 0-3 2.6L8 17.4A3 3 0 0 1 5 20H3M5 10h10m0 5 6 6m0-6-6 6" />,
  procedure: <><rect x="3" y="3" width="12" height="6" rx="1.5" /><path d="M9 9v6a3 3 0 0 0 3 3h2" /><path d="m16 13 6 5-6 5Z" /></>,
  trigger: <path d="m13 2-9 12h7l-1 8 10-12h-7l1-8Z" />,
  more: <><circle cx="5" cy="12" r="1" /><circle cx="12" cy="12" r="1" /><circle cx="19" cy="12" r="1" /></>,
  undo: <path d="M9 5 4 10l5 5M4 10h10a6 6 0 0 1 6 6v3" />,
  redo: <path d="m15 5 5 5-5 5m5-5H10a6 6 0 0 0-6 6v3" />,
  select: <path d="M8 3H3v5m13-5h5v5M3 16v5h5m13-5v5h-5M9 9h6v6H9Z" />,
  boxSelect: <rect x="3.5" y="5" width="17" height="14" rx="1.5" strokeDasharray="3 2" />,
  grip: <path d="M9 6h.01M15 6h.01M9 12h.01M15 12h.01M9 18h.01M15 18h.01" strokeWidth="2.8" />,
  close: <path d="m6 6 12 12M6 18 18 6" />,
  error: <><circle cx="12" cy="12" r="9" /><path d="m9 9 6 6m0-6-6 6" /></>,
  add: <path d="M12 5v14M5 12h14" />,
  remove: <path d="M5 12h14" />,
  check: <path d="m5 12 4 4 10-10" />,

  export: <><path d="M12 15V3m-4 4 4-4 4 4M5 11v9h14v-9" /></>,
  chart: <><path d="M4 20V10m8 10V4m8 16v-7" /></>,
  copy: <><rect x="8" y="8" width="12" height="13" rx="2" /><path d="M16 8V3H3v13h5" /></>,
  textSelection: <path d="M8 4H4v4m12-4h4v4M4 16v4h4m12-4v4h-4M8 10h8m-8 4h5" />,
  textLine: <><rect x="3.5" y="9" width="17" height="6" rx="1.5" /><path d="M6 5h12m-12 7h9m-9 7h12" /></>,
  paste: <><rect x="8" y="2.5" width="8" height="3.5" rx="1" /><path d="M8 4H6a2 2 0 0 0-2 2v13.5a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V6a2 2 0 0 0-2-2h-2" /></>,
  clipboardWrite: <><rect x="8" y="2.5" width="8" height="3.5" rx="1" /><path d="M8 4H6a2 2 0 0 0-2 2v13.5a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V6a2 2 0 0 0-2-2h-2M12 9v8m-3-3 3 3 3-3" /></>,
  selectAll: <><rect x="3.5" y="3.5" width="17" height="17" rx="2" strokeDasharray="3.5 2.5" /><path d="M8 9h8M8 12h8M8 15h5" /></>,
  eraser: <><path d="M20.5 19.5h-13L3.8 15.8a1.5 1.5 0 0 1 0-2.1l8.1-8.1a1.5 1.5 0 0 1 2.1 0l4.9 4.9a1.5 1.5 0 0 1 0 2.1L12 19.5" /><path d="m8 9.5 7 7" /></>,
  reset: <path d="M4.5 12a7.5 7.5 0 1 0 2.2-5.3L4.5 9M4.5 4.5V9H9" />,
  play: <path d="m8 5 11 7-11 7Z" fill="currentColor" stroke="none" />,
  breakpoint: <circle cx="12" cy="12" r="5" />,
  pause: <path d="M8 5v14M16 5v14" strokeWidth="3" />,
  stop: <rect x="6" y="6" width="12" height="12" rx="2" fill="currentColor" stroke="none" />,
  expand: <path d="M8 3H3v5m13-5h5v5M3 16v5h5m13-5v5h-5" />,
  collapse: <path d="M8 3v5H3m18 0h-5V3m0 18v-5h5M3 16h5v5" />,
  split: <><rect x="3" y="3" width="18" height="18" rx="2" /><path d="M3 12h18" /></>,
  fit: <><path d="M9 3H3v6m12-6h6v6M3 15v6h6m12-6v6h-6" /><rect x="8" y="8" width="8" height="8" rx="1" /></>,
  relationships: <><rect x="3" y="3" width="7" height="6" rx="1.5" /><rect x="14" y="15" width="7" height="6" rx="1.5" /><path d="M6.5 9v7a2 2 0 0 0 2 2H14" /></>,
  chevronDown: <path d="m6 9 6 6 6-6" />,
  chevronUp: <path d="m6 15 6-6 6 6" />,
  chevronLeft: <path d="m15 6-6 6 6 6" />,
  chevronRight: <path d="m9 6 6 6-6 6" />,
  firstPage: <path d="M5 5v14m11-13-6 6 6 6" />,
  lastPage: <path d="M19 5v14M8 6l6 6-6 6" />,
  question: <><path d="M21 11a8 8 0 0 1-8 8H8l-5 3V11a9 9 0 0 1 18 0Z" /><path d="M9.5 8a2.5 2.5 0 0 1 5 0c0 1.5-2.5 2-2.5 3.5M12 15h.01" /></>,
  import: <path d="M12 3.5v11m-3.5-3.5 3.5 3.5 3.5-3.5M4.5 13.5V18a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2v-4.5" />,
  preflight: <>{documentOutline}<path d="m8.75 13.25 2.25 2.25 4.25-4.25" /></>,
  report: <>{documentOutline}<path d="M9 12.5h6M9 16h4.5" /></>,
  eye: <><path d="M2.5 12s3.5-6 9.5-6 9.5 6 9.5 6-3.5 6-9.5 6-9.5-6-9.5-6Z" /><circle cx="12" cy="12" r="2.5" /></>,
  stickyNote: <><path d="M5.5 4h13A1.5 1.5 0 0 1 20 5.5v9.25L14.75 20H5.5A1.5 1.5 0 0 1 4 18.5v-13A1.5 1.5 0 0 1 5.5 4Z" /><path d="M14.5 20v-4a1.5 1.5 0 0 1 1.5-1.5h4" /></>,
  folder: <path d="M3.5 8V6.5A1.5 1.5 0 0 1 5 5h4l2 2h8A1.5 1.5 0 0 1 20.5 8.5V18A1.5 1.5 0 0 1 19 19.5H5A1.5 1.5 0 0 1 3.5 18Z" />,
  folderAdd: <><path d="M3.5 8V6.5A1.5 1.5 0 0 1 5 5h4l2 2h8A1.5 1.5 0 0 1 20.5 8.5V18A1.5 1.5 0 0 1 19 19.5H5A1.5 1.5 0 0 1 3.5 18Z" /><path d="M9.5 13h5M12 10.5v5" /></>,
  folderOpen: <path d="M3.5 18V6.5A1.5 1.5 0 0 1 5 5h4l2 2h7a1.5 1.5 0 0 1 1.5 1.5V11M3.5 18l2.6-6.1a1.5 1.5 0 0 1 1.4-.9h13a1 1 0 0 1 .9 1.4l-2.6 6.2a1.5 1.5 0 0 1-1.4.9H5A1.5 1.5 0 0 1 3.5 18Z" />,
  document: documentOutline,
  documentAdd: <>{documentOutline}<path d="M9 14h6m-3-3v6" /></>,
  documents: <><path d="M3.5 7v11.5a2 2 0 0 0 2 2h10" /><path d="M14.5 3.5H8A1.5 1.5 0 0 0 6.5 5v11A1.5 1.5 0 0 0 8 17.5h11a1.5 1.5 0 0 0 1.5-1.5V9.5Zm0 0v6h6" /></>,
  diff: <path d="M4.5 7.5h7m-3.5-3.5v7m4.5 6h7" />,
  codeDocument: <>{documentOutline}<path d="m10.25 11.5-2.5 2.5 2.5 2.5m3.5-5 2.5 2.5-2.5 2.5" /></>,
  save: <>{documentOutline}<path d="M12 10.5v6m-2.5-2.5 2.5 2.5 2.5-2.5" /></>,
  floppyDisk: <><path d="M5 3h12l4 4v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Z" /><path d="M7.5 3v6H16V3M7.5 21v-7h9v7" /></>,
  edit: <path d="m14.5 5.5 4 4M5 19l4.5-1 9.8-9.8a2.8 2.8 0 0 0-4-4L5.5 14Z" />,
  trash: <path d="M4 6.5h16M9 6.5V4h6v2.5M6 6.5l1 12a1.5 1.5 0 0 0 1.5 1.5h7a1.5 1.5 0 0 0 1.5-1.5l1-12M10 10v6m4-6v6" />,
  archive: <><rect x="3.5" y="4.5" width="17" height="4.5" rx="1.2" /><path d="M5 9v9a1.5 1.5 0 0 0 1.5 1.5h11A1.5 1.5 0 0 0 19 18V9m-9 4h4" /></>,
  viewer: <><rect x="3.5" y="4.5" width="17" height="13" rx="2" /><path d="M8.5 20.5h7M12 17.5v3m-2-12-2.5 2.5 2.5 2.5m4-5 2.5 2.5-2.5 2.5" /></>,
  refresh: <path d="M20.25 10a8.5 8.5 0 0 0-14.5-4L3.5 8.5m0-4.5v4.5H8m-4.25 5.5a8.5 8.5 0 0 0 14.5 4l2.25-2.5m0 4.5v-4.5H16" />,
  upgrade: <><circle cx="12" cy="12" r="9" /><path d="M12 16V8m-3.5 3.5L12 8l3.5 3.5" /></>,
  settings: <><path d="m10 3.5-.65 2.2-1.9 1.1-2.25-.6-2 3.5 1.6 1.6v1.4l-1.6 1.6 2 3.5 2.25-.6 1.9 1.1.65 2.2h4l.65-2.2 1.9-1.1 2.25.6 2-3.5-1.6-1.6v-1.4l1.6-1.6-2-3.5-2.25.6-1.9-1.1-.65-2.2Z" /><circle cx="12" cy="12" r="2.8" /></>,
  keyboard: <><rect x="2.5" y="5.5" width="19" height="13" rx="2" /><path d="M6.5 9.5h.01M10 9.5h.01M14 9.5h.01M17.5 9.5h.01M6.5 14.5h.01M10 14.5h4M17.5 14.5h.01" /></>,
  lock: <><rect x="6" y="10" width="12" height="11" rx="2" /><path d="M9 10V7a3 3 0 0 1 6 0v3m-3 5v2" /></>,
  unlock: <><rect x="6" y="10" width="12" height="11" rx="2" /><path d="M9 10V7a3 3 0 0 1 5.8-1m-2.8 9v2" /></>,
  bell: <path d="M18 9.5a6 6 0 0 0-12 0c0 4.5-1.7 6-2.5 7.5h17c-.8-1.5-2.5-3-2.5-7.5Zm-8.25 10.25a2.5 2.5 0 0 0 4.5 0" />,
  sidebarLeft: <>{sidebarOutline}<path d="M9 4.5v15" /></>,
  sidebarRight: <>{sidebarOutline}<path d="M15 4.5v15" /></>,
  search: <><circle cx="10.5" cy="10.5" r="6.5" /><path d="m16 16 4 4" /></>,
  filter: <path d="M3.5 6.5h17M6.5 12h11M9.5 17.5h5" />,
  appearance: <><circle cx="12" cy="12" r="8" /><path d="M12 4v16" /><path d="M12 4a8 8 0 0 1 0 16Z" fill="currentColor" stroke="none" /></>,
  canvas: <><rect x="3" y="3" width="7" height="8" rx="1.5" /><rect x="14" y="13" width="7" height="8" rx="1.5" /><path d="M6.5 11v6H14M6 6h1m10 10h1" /></>,
  database: <><ellipse cx="12" cy="5" rx="8" ry="3" /><path d="M4 5v14c0 4 16 4 16 0V5M4 12c0 4 16 4 16 0" /></>,
  history: <><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></>,
  git: <><circle cx="6" cy="5" r="2" /><circle cx="6" cy="19" r="2" /><circle cx="18" cy="5" r="2" /><path d="M6 7v10m12-10c0 6-12 3-12 9" /></>,
  gitFetch: <><circle cx="12" cy="12" r="9" strokeDasharray="2 5.07" strokeDashoffset="1" /><path d="M12 8v8m-3.25-3.25L12 16l3.25-3.25" /></>,
  gitPull: <><circle cx="12" cy="12" r="9" /><path d="M12 8v8m-3.25-3.25L12 16l3.25-3.25" /></>,
  gitPush: <><circle cx="12" cy="12" r="9" /><path d="M12 16V8m-3.25 3.25L12 8l3.25 3.25" /></>,
  ai: <><path d="m12 3 2.5 6.5L21 12l-6.5 2.5L12 21l-2.5-6.5L3 12l6.5-2.5L12 3Z" /><path d="M20 2v4m-2-2h4" /></>,
  cloud: <path d="M6 19a4.5 4.5 0 0 1-1-8.9 7 7 0 0 1 13.5-1.6A5.3 5.3 0 0 1 18 19H6Z" />,
  shield: <><path d="m12 3 8 3v6c0 5-8 9-8 9s-8-4-8-9V6l8-3Z" /><path d="m8 12 3 3 5-6" /></>,
  info: <><circle cx="12" cy="12" r="9" /><path d="M12 11v6m0-10v.5" /></>,
  warning: <><path d="M10.3 4.8a2 2 0 0 1 3.4 0l7.8 13A2 2 0 0 1 19.8 21H4.2a2 2 0 0 1-1.7-3.2Z" /><path d="M12 9v4m0 4h.01" /></>,
  grid: <><rect x="3" y="3" width="7" height="7" rx="1.5" /><rect x="14" y="3" width="7" height="7" rx="1.5" /><rect x="3" y="14" width="7" height="7" rx="1.5" /><rect x="14" y="14" width="7" height="7" rx="1.5" /></>,
  sliders: <><path d="M4 6h5m6 0h5M4 12h10m6 0h0M4 18h2m6 0h8" /><circle cx="12" cy="6" r="3" /><circle cx="17" cy="12" r="3" /><circle cx="9" cy="18" r="3" /></>,
  terminal: <><rect x="3" y="4" width="18" height="16" rx="2.5" /><path d="m7.5 9.5 3 2.5-3 2.5M12.5 14.5h4" /></>,
  terminalAdd: <path d="M12 19.5H5.5A2.5 2.5 0 0 1 3 17V7a2.5 2.5 0 0 1 2.5-2.5h13A2.5 2.5 0 0 1 21 7v4M7 9.5l3 2.5-3 2.5M18 13.5v8m-4-4h8" />,
  pin: <path d="M15 4.5 19.5 9l-2 2-1.5-.5-3.5 3.5.5 3.5-1.5 1.5-3.25-3.25L4 20l4.25-4.25L5 12.5 6.5 11l3.5.5 3.5-3.5-.5-1.5Z" />,
  splitRight: <><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M12 4v16" /></>,
  splitDown: <><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M3 12h18" /></>,
  closeOthers: <><rect x="6" y="4" width="14" height="12" rx="2" /><path d="M4 8v10a2 2 0 0 0 2 2h10M10.5 7.5l5 5m0-5-5 5" /></>,
  server: <><rect x="3.5" y="4" width="17" height="6.5" rx="1.75" /><rect x="3.5" y="13.5" width="17" height="6.5" rx="1.75" /><circle cx="7.25" cy="7.25" r="0.85" fill="currentColor" stroke="none" /><circle cx="7.25" cy="16.75" r="0.85" fill="currentColor" stroke="none" /><path d="M11 7.25h5.5M11 16.75h5.5" /></>,
  tunnel: <><path d="M4 9h14m-3.5-3.5L18 9l-3.5 3.5" /><path d="M20 15H6m3.5-3.5L6 15l3.5 3.5" /></>,
  flask: <><path d="M9.5 3.5h5M10.5 3.5v5.2L5.3 17.8A1.8 1.8 0 0 0 6.9 20.5h10.2a1.8 1.8 0 0 0 1.6-2.7l-5.2-9.1V3.5" /><path d="M7.8 15h8.4" /></>,
  rocket: <><path d="M4.5 16.5c-1.5 1.26-2 5-2 5s3.74-.5 5-2c.71-.84.7-2.13-.09-2.91a2.18 2.18 0 0 0-2.91-.09Z" /><path d="m12 15-3-3a22 22 0 0 1 2-3.95A12.88 12.88 0 0 1 22 2c0 2.72-.78 7.5-6 11a22.35 22.35 0 0 1-4 2Z" /><path d="M9 12H4s.55-3.03 2-4c1.62-1.08 5 0 5 0M12 15v5s3.03-.55 4-2c1.08-1.62 0-5 0-5" /></>,
  flame: <path d="M12 3c.5 3-1.5 4.8-1.5 7 0 1.2.8 2 1.8 2 1.3 0 2.2-1.1 2.2-2.6 0-.7-.1-1.4-.4-2.1C16.8 9 18.5 11.4 18.5 14a6.5 6.5 0 1 1-13 0c0-3.2 2-5.6 4-7.5 1.1-1 2.1-2 2.5-3.5Z" />,
  globe: <><circle cx="12" cy="12" r="9" /><path d="M3.5 9h17M3.5 15h17M12 3a13.5 13.5 0 0 1 0 18M12 3a13.5 13.5 0 0 0 0 18" /></>,
  home: <><path d="M3.5 10.5 12 3.5l8.5 7" /><path d="M5.5 9v10a1.5 1.5 0 0 0 1.5 1.5h10a1.5 1.5 0 0 0 1.5-1.5V9" /><path d="M9.5 20.5v-6a1 1 0 0 1 1-1h3a1 1 0 0 1 1 1v6" /></>,
  work: <><rect x="3.5" y="7.5" width="17" height="12.5" rx="2.25" /><path d="M8.5 7.5V5.75A1.75 1.75 0 0 1 10.25 4h3.5a1.75 1.75 0 0 1 1.75 1.75V7.5M3.5 12.25h17M10.5 12.25v1.5h3v-1.5" /></>,
  office: <><path d="M4.5 20.5V5.5A1.5 1.5 0 0 1 6 4h7a1.5 1.5 0 0 1 1.5 1.5v15M14.5 10H18a1.5 1.5 0 0 1 1.5 1.5v9M3 20.5h18" /><path d="M7.5 8h1M10.5 8h1M7.5 11.5h1M10.5 11.5h1M8.25 20.5V16h2.5v4.5M16.75 13.5h.5M16.75 16.5h.5" /></>,
  laptop: <><rect x="4.5" y="5" width="15" height="11" rx="1.75" /><path d="M2.5 19h19" /></>,
  cpu: <><rect x="6.5" y="6.5" width="11" height="11" rx="2" /><rect x="9.75" y="9.75" width="4.5" height="4.5" rx="0.75" /><path d="M9.5 3.5v3M14.5 3.5v3M9.5 17.5v3M14.5 17.5v3M3.5 9.5h3M3.5 14.5h3M17.5 9.5h3M17.5 14.5h3" /></>,
  code: <path d="m8 8-4 4 4 4m8-8 4 4-4 4m-5.5 2 3-12" />,
  bolt: <path d="M13 2.5 5 13.5h6l-1 8 9-11h-6l1-8Z" />,
  comment: <><path d="M21 11.5a8.5 8.5 0 0 1-8.5 8.5c-1.4 0-2.7-.3-3.9-.9L3.5 20.5l1.4-4.7A8.4 8.4 0 0 1 4 11.5a8.5 8.5 0 1 1 17 0Z" /><path d="M8.5 10.5h7M8.5 14h4.5" /></>,
  agent: (
    <>
      <path d="M12 7.5V4.8" />
      <circle cx="12" cy="3.5" r="1.25" fill="currentColor" stroke="none" />
      <rect x="4" y="7.5" width="16" height="12.5" rx="4.5" />
      <path d="M2.2 12.8v2.2M21.8 12.8v2.2" />
      <circle cx="9.2" cy="13.2" r="1.15" fill="currentColor" stroke="none" />
      <path d="M13.5 13.5c.55-.85 1.85-.85 2.4 0" />
      <path d="M9.8 16.6c.7.65 1.45.95 2.2.95s1.5-.3 2.2-.95" />
    </>
  ),
  badge: (
    <>
      <rect x="4.5" y="4.5" width="15" height="16.5" rx="2.5" />
      <path d="M9.5 7.5h5" />
      <circle cx="12" cy="12.2" r="2" />
      <path d="M8.6 17.5c.75-1.35 1.95-2 3.4-2s2.65.65 3.4 2" />
    </>
  ),
  github: <path d="M9 19c-4.3 1.4-4.3-2.5-6-3m12 5v-3.5c0-1 .1-1.4-.5-2 2.8-.3 5.5-1.4 5.5-6a4.6 4.6 0 0 0-1.3-3.2 4.2 4.2 0 0 0-.1-3.2s-1.1-.3-3.5 1.3a12.3 12.3 0 0 0-6.2 0C6.5 2.8 5.4 3.1 5.4 3.1a4.2 4.2 0 0 0-.1 3.2A4.6 4.6 0 0 0 4 9.5c0 4.6 2.7 5.7 5.5 6-.6.6-.6 1.2-.5 2V21" />,
  issueOpen: <><circle cx="12" cy="12" r="8.5" /><circle cx="12" cy="12" r="1.5" fill="currentColor" stroke="none" /></>,
  pullRequest: <><circle cx="6.5" cy="6" r="2.2" /><circle cx="6.5" cy="18" r="2.2" /><circle cx="17.5" cy="18" r="2.2" /><path d="M6.5 8.2v7.6M13 6h2.2A2.3 2.3 0 0 1 17.5 8.3v7.5M14.5 4l-2 2 2 2" /></>,
  externalLink: <path d="M14 4.5h5.5V10M19.5 4.5l-8 8M10.5 6.5H6a1.5 1.5 0 0 0-1.5 1.5v10A1.5 1.5 0 0 0 6 19.5h10a1.5 1.5 0 0 0 1.5-1.5v-4.5" />,
  taskCheck: <><rect x="3.5" y="4" width="17" height="16" rx="2.5" /><path d="m7.5 10 1.5 1.5 3-3M14 10h3M7.5 15h9.5" /></>,
} satisfies Record<string, ReactNode>;

export type ActionIconName = keyof typeof paths;

const solidPaths: Partial<Record<ActionIconName, ReactNode>> = {
  folder: (
    <path
      d="M2.75 7.5A2.25 2.25 0 0 1 5 5.25h4.1c.48 0 .93.19 1.27.53L11.6 7H19a2.25 2.25 0 0 1 2.25 2.25v8.5A2.25 2.25 0 0 1 19 20H5a2.25 2.25 0 0 1-2.25-2.25V7.5Z"
      fill="currentColor"
      stroke="none"
    />
  ),
  documents: (
    <>
      <path
        d="M5 6.5A1.5 1.5 0 0 0 3.5 8v10.5A2.5 2.5 0 0 0 6 21h9.5a1.5 1.5 0 0 0 1.5-1.5V19H8.5A3 3 0 0 1 5.5 16V6.5H5Z"
        fill="currentColor"
        stroke="none"
        opacity="0.72"
      />
      <path
        d="M8.5 3A2 2 0 0 0 6.5 5v11a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V9.5h-4.75A1.75 1.75 0 0 1 14 7.75V3H8.5Zm7 .25v4.5c0 .14.11.25.25.25h4.5L15.5 3.25Z"
        fill="currentColor"
        stroke="none"
      />
    </>
  ),
  search: (
    <>
      <circle cx="10.5" cy="10.5" r="6.5" fill="currentColor" fillOpacity="0.22" strokeWidth="2.35" />
      <path d="m15.75 15.75 4.5 4.5" strokeWidth="2.55" />
    </>
  ),
  git: (
    <>
      <circle cx="6" cy="5" r="2.75" fill="currentColor" stroke="none" />
      <circle cx="6" cy="19" r="2.75" fill="currentColor" stroke="none" />
      <circle cx="18" cy="5" r="2.75" fill="currentColor" stroke="none" />
      <path d="M6 7.5v9m12-9c0 5.5-12 2.8-12 8.5" strokeWidth="2.2" />
    </>
  ),
  taskCheck: (
    <>
      <rect x="3" y="3.5" width="18" height="17" rx="3" fill="currentColor" stroke="none" />
      <path d="m7.25 10 1.65 1.65 3.1-3.15M14.25 10h2.75M7.25 15h9.75" stroke="var(--ds-icon-cutout, var(--ds-window))" strokeWidth="1.9" />
    </>
  ),
  comment: (
    <>
      <path
        d="M12.5 3A8.5 8.5 0 0 0 4 11.5c0 1.6.44 3.09 1.21 4.37L3.7 20.3a.5.5 0 0 0 .64.63l4.38-1.46A8.5 8.5 0 1 0 12.5 3Z"
        fill="currentColor"
        stroke="none"
      />
      <path d="M8.5 10.5h7M8.5 14h4.5" stroke="var(--ds-icon-cutout, var(--ds-window))" strokeWidth="1.9" />
    </>
  ),
  extensions: (
    <>
      <rect x="3.25" y="3.25" width="7.25" height="7.25" rx="1.75" fill="currentColor" stroke="none" />
      <rect x="3.25" y="13.75" width="7.25" height="7.25" rx="1.75" fill="currentColor" stroke="none" />
      <rect x="13.75" y="13.75" width="7.25" height="7.25" rx="1.75" fill="currentColor" stroke="none" />
      <path d="m17.5 2.1 4.9 4.9-4.9 4.9L12.6 7Z" fill="currentColor" stroke="none" />
    </>
  ),
  agent: (
    <>
      <path d="M12 7.5V4.8M2.2 12.6v2.6M21.8 12.6v2.6" strokeWidth="2" />
      <circle cx="12" cy="3.4" r="1.45" fill="currentColor" stroke="none" />
      <rect x="3.75" y="7.25" width="16.5" height="13" rx="4.75" fill="currentColor" stroke="none" />
      <circle cx="9.2" cy="13.1" r="1.3" fill="var(--ds-icon-cutout, var(--ds-window))" stroke="none" />
      <path d="M13.4 13.4c.55-.85 1.85-.85 2.4 0M9.7 16.5c.72.68 1.5.98 2.3.98s1.58-.3 2.3-.98" stroke="var(--ds-icon-cutout, var(--ds-window))" strokeWidth="1.8" />
    </>
  ),
  server: (
    <>
      <rect x="3" y="3.75" width="18" height="7" rx="2" fill="currentColor" stroke="none" />
      <rect x="3" y="13.25" width="18" height="7" rx="2" fill="currentColor" stroke="none" />
      <circle cx="7.25" cy="7.25" r="1.05" fill="var(--ds-icon-cutout, var(--ds-window))" stroke="none" />
      <circle cx="7.25" cy="16.75" r="1.05" fill="var(--ds-icon-cutout, var(--ds-window))" stroke="none" />
      <path d="M11 7.25h5.5M11 16.75h5.5" stroke="var(--ds-icon-cutout, var(--ds-window))" strokeWidth="1.85" />
    </>
  ),
  tunnel: (
    <>
      <path d="M4 9h14m-3.5-3.5L18 9l-3.5 3.5" strokeWidth="2.25" />
      <path d="M20 15H6m3.5-3.5L6 15l3.5 3.5" strokeWidth="2.25" />
    </>
  ),
  shield: (
    <>
      <path d="m12 2.5 8.5 3.2v6.2c0 5.3-8.5 9.6-8.5 9.6S3.5 17.2 3.5 11.9V5.7L12 2.5Z" fill="currentColor" stroke="none" />
      <path d="m8.25 12 2.75 2.75 5-5.5" stroke="var(--ds-icon-cutout, var(--ds-window))" strokeWidth="2.1" />
    </>
  ),
  flask: (
    <>
      <path d="M9.5 3.5h5M10.5 3.5v5.2L5.3 17.8A1.8 1.8 0 0 0 6.9 20.5h10.2a1.8 1.8 0 0 0 1.6-2.7l-5.2-9.1V3.5" strokeWidth="1.9" />
      <path d="M7.6 14h8.8l2.1 3.7a1.5 1.5 0 0 1-1.3 2.3H6.8a1.5 1.5 0 0 1-1.3-2.3L7.6 14Z" fill="currentColor" stroke="none" />
    </>
  ),
  rocket: (
    <>
      <path d="M4.5 16.5c-1.5 1.26-2 5-2 5s3.74-.5 5-2c.71-.84.7-2.13-.09-2.91a2.18 2.18 0 0 0-2.91-.09Z" fill="currentColor" stroke="none" />
      <path d="m12 15-3-3a22 22 0 0 1 2-3.95A12.88 12.88 0 0 1 22 2c0 2.72-.78 7.5-6 11a22.35 22.35 0 0 1-4 2Z" fill="currentColor" stroke="none" />
      <path d="M9 12H4s.55-3.03 2-4c1.62-1.08 5 0 5 0M12 15v5s3.03-.55 4-2c1.08-1.62 0-5 0-5" fill="currentColor" stroke="none" opacity="0.72" />
    </>
  ),
  code: <path d="m8 8-4 4 4 4m8-8 4 4-4 4m-5.5 2 3-12" strokeWidth="2.35" />,
  database: (
    <>
      <ellipse cx="12" cy="5.5" rx="8" ry="3.2" fill="currentColor" stroke="none" />
      <path d="M4 7.5V12c0 2.1 3.6 3.5 8 3.5s8-1.4 8-3.5V7.5c-1.8 1.5-4.7 2.2-8 2.2S5.8 9 4 7.5Z" fill="currentColor" stroke="none" />
      <path d="M4 14v4.5c0 2.1 3.6 3.5 8 3.5s8-1.4 8-3.5V14c-1.8 1.5-4.7 2.2-8 2.2S5.8 15.5 4 14Z" fill="currentColor" stroke="none" />
    </>
  ),
  cloud: <path d="M6 19.5a4.8 4.8 0 0 1-1.1-9.4 7.3 7.3 0 0 1 14-1.7A5.6 5.6 0 0 1 18 19.5H6Z" fill="currentColor" stroke="none" />,
  flame: <path d="M12 2.5c.55 3.1-1.5 4.9-1.5 7.2 0 1.2.8 2 1.8 2 1.3 0 2.2-1.1 2.2-2.6 0-.7-.1-1.4-.4-2.1 2.9 2 4.6 4.5 4.6 7.2a6.75 6.75 0 1 1-13.5 0c0-3.3 2.1-5.8 4.2-7.8 1.1-1 2.1-2 2.6-3.9Z" fill="currentColor" stroke="none" />,
  globe: (
    <>
      <circle cx="12" cy="12" r="9.25" fill="currentColor" stroke="none" />
      <path d="M3.25 9.25h17.5M3.25 14.75h17.5M12 2.75a13.5 13.5 0 0 1 0 18.5M12 2.75a13.5 13.5 0 0 0 0 18.5" stroke="var(--ds-icon-cutout, var(--ds-window))" strokeWidth="1.45" />
    </>
  ),
  terminal: (
    <>
      <rect x="2.75" y="3.75" width="18.5" height="16.5" rx="2.75" fill="currentColor" stroke="none" />
      <path d="m7.5 9.5 3 2.5-3 2.5M12.5 14.5h4" stroke="var(--ds-icon-cutout, var(--ds-window))" strokeWidth="2" />
    </>
  ),
  home: (
    <>
      <path d="M11.35 3.1a1 1 0 0 1 1.3 0l8.35 6.9a.75.75 0 0 1-.48 1.33H19v7.42A2 2 0 0 1 17 20.75H7a2 2 0 0 1-2-2v-7.42H3.48A.75.75 0 0 1 3 10l8.35-6.9Z" fill="currentColor" stroke="none" />
      <path d="M9.75 20.75v-6.25a1 1 0 0 1 1-1h2.5a1 1 0 0 1 1 1v6.25Z" fill="var(--ds-icon-cutout, var(--ds-window))" stroke="none" />
    </>
  ),
  work: (
    <>
      <path d="M8.5 7.5V5.75A1.75 1.75 0 0 1 10.25 4h3.5a1.75 1.75 0 0 1 1.75 1.75V7.5" strokeWidth="1.9" />
      <rect x="3" y="7.25" width="18" height="13.25" rx="2.5" fill="currentColor" stroke="none" />
      <path d="M3 12.25h18" stroke="var(--ds-icon-cutout, var(--ds-window))" strokeWidth="1.6" />
      <rect x="10.25" y="11" width="3.5" height="2.5" rx="0.75" fill="var(--ds-icon-cutout, var(--ds-window))" stroke="none" />
    </>
  ),
  office: (
    <>
      <path d="M14.5 9.75H18A1.75 1.75 0 0 1 19.75 11.5V20.5H14.5V9.75Z" fill="currentColor" stroke="none" opacity="0.78" />
      <path d="M4.25 5.5A1.75 1.75 0 0 1 6 3.75h7A1.75 1.75 0 0 1 14.75 5.5v15H4.25v-15Z" fill="currentColor" stroke="none" />
      <path d="M3 20.5h18" strokeWidth="1.75" />
      <path d="M7.5 8h1.2M10.3 8h1.2M7.5 11.5h1.2M10.3 11.5h1.2M16.5 13.5h1M16.5 16.5h1" stroke="var(--ds-icon-cutout, var(--ds-window))" strokeWidth="1.75" />
      <rect x="8.25" y="15.75" width="2.5" height="4.75" rx="0.5" fill="var(--ds-icon-cutout, var(--ds-window))" stroke="none" />
    </>
  ),
  laptop: (
    <>
      <rect x="4" y="4.75" width="16" height="11.5" rx="2" fill="currentColor" stroke="none" />
      <path d="M2.5 19h19" strokeWidth="2.3" />
    </>
  ),
  cpu: (
    <>
      <path d="M9.5 3.5v3M14.5 3.5v3M9.5 17.5v3M14.5 17.5v3M3.5 9.5h3M3.5 14.5h3M17.5 9.5h3M17.5 14.5h3" strokeWidth="2" />
      <rect x="6" y="6" width="12" height="12" rx="2.25" fill="currentColor" stroke="none" />
      <rect x="9.5" y="9.5" width="5" height="5" rx="1" fill="var(--ds-icon-cutout, var(--ds-window))" stroke="none" />
    </>
  ),
};

export function ActionIcon({ name, className, filled = false }: { name: ActionIconName; className?: string; filled?: boolean }) {
  const glyph = (filled && solidPaths[name]) || paths[name];
  return <svg className={className} data-filled={filled && solidPaths[name] ? "true" : undefined} aria-hidden="true" focusable="false" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">{glyph}</svg>;
}
