// The part of noVNC's API the screen page uses (the package ships no types).
declare module "@novnc/novnc" {
  export default class RFB extends EventTarget {
    constructor(target: HTMLElement, url: string);
    /** Scale the remote screen to fit the element. */
    scaleViewport: boolean;
    /** Ask the server to make its screen the element's size (CSS pixels), now and when it changes. */
    resizeSession: boolean;
    background: string;
    disconnect(): void;
    focus(): void;
    sendCtrlAltDel(): void;
  }
}
