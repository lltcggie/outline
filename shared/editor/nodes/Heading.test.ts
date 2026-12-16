import copy from "copy-to-clipboard";
import type { Editor } from "../../../app/editor";
import { EditorStyleHelper } from "../styles/EditorStyleHelper";
import Heading from "./Heading";

vi.mock("copy-to-clipboard", () => ({ default: vi.fn() }));

describe.runIf(typeof document !== "undefined")("Heading copy link", () => {
  let originalUrl: string;

  /**
   * Renders a heading the way the editor does, and clicks its anchor button.
   *
   * @param id the id of the heading's position anchor.
   * @returns the url that was copied to the clipboard.
   */
  const copyLinkTo = (id: string) => {
    const heading = new Heading();
    heading.bindEditor({ props: {} } as Editor);

    const container = document.createElement("div");
    const positionAnchor = document.createElement("a");
    positionAnchor.id = id;
    positionAnchor.className = EditorStyleHelper.headingPositionAnchor;

    const content = document.createElement("h2");
    content.className = "heading-content";
    const button = document.createElement("button");
    button.addEventListener("mousedown", heading.handleCopyLink);
    content.appendChild(button);

    container.append(positionAnchor, content);
    document.body.appendChild(container);
    button.dispatchEvent(new MouseEvent("mousedown"));
    container.remove();

    return vi.mocked(copy).mock.calls.at(-1)?.[0];
  };

  beforeEach(() => {
    originalUrl = window.location.href;
    vi.mocked(copy).mockClear();
  });

  afterEach(() => {
    window.history.replaceState(null, "", originalUrl);
  });

  it("should copy the url of the document with the heading as the fragment", () => {
    window.history.replaceState(null, "", "/doc/IbMT8hZDKt");

    expect(copyLinkTo("h-heading")).toBe(
      "http://localhost/doc/IbMT8hZDKt#h-heading"
    );
  });

  it("should percent-encode a heading that is not ASCII", () => {
    window.history.replaceState(null, "", "/doc/IbMT8hZDKt");

    const url = copyLinkTo("h-点をつける・点");

    expect(url).toBe(
      "http://localhost/doc/IbMT8hZDKt#h-%E7%82%B9%E3%82%92%E3%81%A4%E3%81%91%E3%82%8B%E3%83%BB%E7%82%B9"
    );
    expect(decodeURIComponent(new URL(url ?? "").hash)).toBe(
      "#h-点をつける・点"
    );
  });

  it("should replace the fragment and the edit suffix of the current url", () => {
    window.history.replaceState(null, "", "/doc/IbMT8hZDKt/edit#h-old");

    expect(copyLinkTo("h-新しい見出し")).toBe(
      `http://localhost/doc/IbMT8hZDKt#h-${encodeURIComponent("新しい見出し")}`
    );
  });
});
