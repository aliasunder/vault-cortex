import { describe, it, expect } from "vitest"
import { extractHtmlVisibleText, extractSvgText } from "../html.js"
import { assertLinearGrowth, measureCpuMedians, TIMING_FLOOR_MS } from "./helpers/linear-timing.js"

const LARGE_CAP = 1_000_000

const extractAll = (html: string): string => extractHtmlVisibleText({ html, maxBytes: LARGE_CAP })

describe("extractHtmlVisibleText", () => {
  it("returns the visible text of a page, one line per block element", () => {
    const page =
      "<!doctype html><html><head><title>Restart runbook</title></head>" +
      "<body><h1>Restart</h1><p>Stop the <b>service</b> first.</p>" +
      "<ul><li>Check logs</li><li>Start it</li></ul></body></html>"

    expect(extractAll(page)).toBe(
      "Restart runbook\nRestart\nStop the service first.\nCheck logs\nStart it",
    )
  })

  it("drops the text of script, style, noscript and template elements", () => {
    const page =
      "<p>before</p><script>var secret = 1</script><style>p { color: red }</style>" +
      "<noscript>enable scripts</noscript><template><p>inert</p></template><p>after</p>"

    expect(extractAll(page)).toBe("before\nafter")
  })

  it("drops the raw text of iframe, noembed and noframes fallback content", () => {
    const page =
      "<p>shown</p><iframe><p>iframe fallback</p></iframe>" +
      "<noembed>embed fallback</noembed><noframes>frames fallback</noframes>"

    expect(extractAll(page)).toBe("shown")
  })

  it("drops an uppercase SCRIPT element's text", () => {
    expect(extractAll("<P>shown</P><SCRIPT>hidden()</SCRIPT>")).toBe("shown")
  })

  it("ignores a stray closing tag for a hidden element that never opened", () => {
    expect(extractAll("</noscript><p>VISIBLE</p>")).toBe("VISIBLE")
  })

  it("keeps a hidden element's text hidden through a closing tag with another name", () => {
    expect(extractAll("<template>SECRET</noscript>LEAKED</template><p>VISIBLE</p>")).toBe("VISIBLE")
  })

  it("keeps text hidden until the outer element of nested hidden elements closes", () => {
    expect(extractAll("<template><style>a{}</style>inner</template>outer")).toBe("outer")
  })

  it("treats a self-closing script tag as open, as HTML does", () => {
    expect(extractAll('<p>shown</p><script src="app.js"/>hidden()</script><p>after</p>')).toBe(
      "shown\nafter",
    )
  })

  it("drops an inline SVG's title and desc but keeps its visible text", () => {
    const page =
      "<p>Download</p><svg><title>download icon</title><desc>an arrow</desc>" +
      "<text>Q3 total</text></svg><p>After</p>"

    expect(extractAll(page)).toBe("Download\nQ3 total\nAfter")
  })

  it("shows a title after the SVG holding another title closes", () => {
    expect(extractAll("<svg><title>icon</title></svg><title>Page title</title>")).toBe("Page title")
  })

  it("keeps an SVG title hidden after a nested svg closes", () => {
    expect(extractAll("<svg><svg></svg><title>tooltip</title></svg><p>shown</p>")).toBe("shown")
  })

  it("shows the rest of the page after a self-closing desc inside an SVG", () => {
    expect(extractAll("<svg><desc/></svg><p>shown</p>")).toBe("shown")
  })

  it("shows the rest of the page, as raw text, after a self-closing title inside an SVG", () => {
    expect(extractAll("<svg><title/></svg><p>shown</p>")).toBe("</svg><p>shown</p>")
  })

  it("shows a title after a self-closing svg", () => {
    expect(extractAll("<svg/><title>Page title</title>")).toBe("Page title")
  })

  it("puts each label of an inline SVG on its own line", () => {
    expect(extractAll("<p>Chart</p><svg><text>web</text><text>db</text></svg><p>After</p>")).toBe(
      "Chart\nweb\ndb\nAfter",
    )
  })

  it("puts each positioned tspan line of an inline SVG on its own line", () => {
    const page =
      '<svg><text><tspan x="0" y="10">Line one</tspan><tspan x="0" y="22">Line two</tspan></text></svg>'

    expect(extractAll(page)).toBe("Line one\nLine two")
  })

  it("keeps text and tspan elements outside any SVG inline", () => {
    expect(extractAll('<p>a<text>b</text><tspan y="1">c</tspan>d</p>')).toBe("abcd")
  })

  it("drops an inline SVG's metadata", () => {
    const page =
      "<p>before</p><svg><metadata><dc:format>image/svg+xml</dc:format></metadata>" +
      "<text>label</text></svg><p>after</p>"

    expect(extractAll(page)).toBe("before\nlabel\nafter")
  })

  it("drops every CDATA section on a page, an inline SVG's included", () => {
    expect(
      extractAll(
        "<p>kept<![CDATA[ dropped ]]> text</p><svg><text><![CDATA[gone]]>label</text></svg>",
      ),
    ).toBe("kept text\nlabel")
  })

  it("keeps a self-closing script inside an inline SVG open, so its code stays hidden", () => {
    expect(extractAll("<svg><script/>hidden()</script><text>shown</text></svg>")).toBe("shown")
  })

  it("breaks no line for a block element inside a hidden element", () => {
    expect(extractAll("<p>one <template><div>inert</div></template>two</p>")).toBe("one two")
  })

  it("hides everything after a template that never closes", () => {
    expect(extractAll("<p>shown</p><template><p>never shown</p>")).toBe("shown")
  })

  it("drops comments", () => {
    expect(extractAll("<p>kept<!-- dropped --> text</p>")).toBe("kept text")
  })

  it("decodes named and numeric entities", () => {
    expect(extractAll("<p>A &mdash; B &amp; C &#169; &#x2713;</p>")).toBe("A — B & C © ✓")
  })

  it("collapses whitespace runs, line breaks and no-break spaces to one space", () => {
    expect(extractAll("<p>  one \n\t two&nbsp;&nbsp;three  </p>")).toBe("one two three")
  })

  it("keeps a space between words split across inline tags", () => {
    expect(extractAll("<p><span>one</span> <span>two</span><em> three</em></p>")).toBe(
      "one two three",
    )
  })

  it("keeps a space that ends the text inside an inline tag", () => {
    expect(extractAll("<p><b>one </b>two</p>")).toBe("one two")
  })

  it("joins words that inline tags split with no whitespace", () => {
    expect(extractAll("<p>un<b>broken</b></p>")).toBe("unbroken")
  })

  it("separates table cells with spaces and rows with line breaks", () => {
    const table =
      "<table><tr><th>Name</th><th>Port</th></tr><tr><td>api</td><td>8000</td></tr></table>"

    expect(extractAll(table)).toBe("Name Port\napi 8000")
  })

  it("breaks the line at a br element", () => {
    expect(extractAll("<p>first<br>second</p>")).toBe("first\nsecond")
  })

  it("returns an empty string for an empty page", () => {
    expect(extractAll("")).toBe("")
  })

  it("returns an empty string for a page with no visible text", () => {
    expect(extractAll("<html><head><script>x()</script></head><body> </body></html>")).toBe("")
  })

  it("stops reading once the text reaches maxBytes", () => {
    const page = Array.from({ length: 50 }, (_, index) => `<p>paragraph ${index}</p>`).join("")

    // "paragraph 0" is 11 bytes, and each later line adds a line break first
    expect(extractHtmlVisibleText({ html: page, maxBytes: 20 })).toBe("paragraph 0\nparagraph 1")
  })

  it("extracts unclosed nested tags in time linear in their size, up to 1 MB", () => {
    const sizes = [250_000, 500_000, 1_000_000]
    const buildUnclosedTags = (bytes: number): string => {
      return "<div><span><b>x".repeat(Math.ceil(bytes / 15))
    }
    const repeatCount = Math.ceil(1_000_000 / 15)

    // Each <div> starts a line of its own, so every "x" sits on its own line
    expect(extractAll(buildUnclosedTags(1_000_000))).toBe(
      Array.from({ length: repeatCount }, () => "x").join("\n"),
    )
    const medians = measureCpuMedians({
      sizes,
      prepareRun: (bytes) => {
        const html = buildUnclosedTags(bytes)
        return () => {
          extractAll(html)
        }
      },
    })
    assertLinearGrowth({ label: "unclosed nested tags", sizes, medians, floorMs: TIMING_FLOOR_MS })
  }, 35_000)
})

const extractSvg = (svg: string): string => extractSvgText({ svg, maxBytes: LARGE_CAP })

describe("extractSvgText", () => {
  it("returns an SVG file's titles, descriptions and labels, each on its own line", () => {
    const svg =
      '<?xml version="1.0" encoding="UTF-8"?>' +
      '<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">' +
      '<svg xmlns="http://www.w3.org/2000/svg"><title>Network topology</title>' +
      '<desc>Web tier and database</desc><text x="1" y="2">web</text><text x="3" y="4">db</text>' +
      '<g><title>hover tip</title><rect width="5"/></g></svg>'

    expect(extractSvg(svg)).toBe("Network topology\nWeb tier and database\nweb\ndb\nhover tip")
  })

  it("reads the label after a self-closing title as text, not markup", () => {
    expect(extractSvg('<svg><title/><text>Next label</text><rect fill="red"/></svg>')).toBe(
      "Next label",
    )
  })

  it("reads CDATA in a label and a description as text, leaving its entities as written", () => {
    const svg =
      "<svg><desc><![CDATA[About & more]]></desc><text><![CDATA[a < b &amp; c]]></text></svg>"

    expect(extractSvg(svg)).toBe("About & more\na < b &amp; c")
  })

  it("drops style and script content", () => {
    const svg =
      "<svg><style>text > tspan { fill: red }</style>" +
      "<script><![CDATA[if (a < b) run()]]></script><text>label</text></svg>"

    expect(extractSvg(svg)).toBe("label")
  })

  it("shows the rest of the file after a self-closing script", () => {
    expect(extractSvg('<svg><script xlink:href="app.js"/><text>label</text></svg>')).toBe("label")
  })

  it("shows the rest of the file after a self-closing metadata", () => {
    expect(extractSvg("<svg><metadata/><text>web</text></svg>")).toBe("web")
  })

  it("drops an SVG file's RDF metadata, the title it records included", () => {
    const svg =
      "<svg><metadata><rdf:RDF><cc:Work><dc:format>image/svg+xml</dc:format>" +
      "<dc:title>My drawing</dc:title></cc:Work></rdf:RDF></metadata><text>label</text></svg>"

    expect(extractSvg(svg)).toBe("label")
  })

  it("puts each tspan line positioned by x and y on its own line", () => {
    const svg =
      '<svg><text><tspan x="0" y="10">Line one</tspan><tspan x="0" y="22">Line two</tspan></text></svg>'

    expect(extractSvg(svg)).toBe("Line one\nLine two")
  })

  it("starts a new line at a tspan that sets its own y without an x", () => {
    const svg =
      '<svg><text><tspan y="10">Line one</tspan><tspan y="22">Line two</tspan></text></svg>'

    expect(extractSvg(svg)).toBe("Line one\nLine two")
  })

  it("starts a new line at a wrapped tspan that sets x and dy", () => {
    const svg =
      '<svg><text><tspan x="0" dy="0">First line</tspan>' +
      '<tspan x="0" dy="1.1em">second line</tspan></text></svg>'

    expect(extractSvg(svg)).toBe("First line\nsecond line")
  })

  it("starts a positioned tspan's line where it opens, after the label text before it", () => {
    const svg = '<svg><text>Revenue<tspan x="0" dy="1.2em">by quarter</tspan></text></svg>'

    expect(extractSvg(svg)).toBe("Revenue\nby quarter")
  })

  it("keeps a word whole when tspans on one y split it, as Illustrator writes kerning", () => {
    const svg =
      '<svg><text><tspan x="0" y="0">Haz</tspan><tspan x="31.2" y="0">a</tspan>' +
      '<tspan x="39.8" y="0">rd</tspan><tspan x="0" y="19.2">map</tspan></text></svg>'

    expect(extractSvg(svg)).toBe("Hazard\nmap")
  })

  it("starts a new line at a y the label already used on an earlier line", () => {
    const svg =
      '<svg><text><tspan y="10">Left</tspan><tspan y="22">lower</tspan>' +
      '<tspan y="10">right</tspan></text></svg>'

    expect(extractSvg(svg)).toBe("Left\nlower\nright")
  })

  it("starts a new line at a tspan whose y matches only the label before its own", () => {
    const svg =
      '<svg><text><tspan y="10">web</tspan></text>' +
      '<text>Revenue<tspan y="10">2024</tspan></text></svg>'

    expect(extractSvg(svg)).toBe("web\nRevenue\n2024")
  })

  it("starts a new line at a y after a line that dy placed", () => {
    const svg =
      '<svg><text><tspan y="0">one</tspan><tspan x="0" dy="12">two</tspan>' +
      '<tspan y="0">three</tspan></text></svg>'

    expect(extractSvg(svg)).toBe("one\ntwo\nthree")
  })

  it("starts a new line at each dy when wrapped tspans repeat one y, as D3 and Plotly write them", () => {
    const svg =
      '<svg><text><tspan x="0" y="9" dy="0.71em">First line</tspan>' +
      '<tspan x="0" y="9" dy="1.81em">second line</tspan></text></svg>'

    expect(extractSvg(svg)).toBe("First line\nsecond line")
  })

  it("keeps a word whole when a tspan with no y sits between two on one y", () => {
    const svg =
      '<svg><text><tspan y="10">Haz</tspan><tspan font-weight="bold">a</tspan>' +
      '<tspan y="10">rd</tspan></text></svg>'

    expect(extractSvg(svg)).toBe("Hazard")
  })

  it("starts a new line at a y that only a self-closing tspan before it set", () => {
    const svg =
      '<svg><text><tspan y="10">Load</tspan><tspan y="24"/>' +
      '<tspan y="24">balancer</tspan></text></svg>'

    expect(extractSvg(svg)).toBe("Load\nbalancer")
  })

  it("keeps a tspan that sets only x on the line it continues", () => {
    expect(extractSvg('<svg><text>Name <tspan x="80">Value</tspan></text></svg>')).toBe(
      "Name Value",
    )
  })

  it("keeps a subscript or superscript tspan inside its word", () => {
    const svg =
      '<svg><text>H<tspan baseline-shift="sub">2</tspan>O and ' +
      'm<tspan dy="-5">2</tspan></text></svg>'

    expect(extractSvg(svg)).toBe("H2O and m2")
  })

  it("keeps a word whole across a self-closing positioned tspan, which holds no text", () => {
    expect(extractSvg('<svg><text>Load<tspan y="24"/>balancer</text></svg>')).toBe("Loadbalancer")
  })

  it("starts a positioned tspan's line when an empty tspan comes first inside it", () => {
    const svg =
      '<svg><text><tspan x="0" y="1">one</tspan>' +
      '<tspan x="0" y="2"><tspan dx="1"></tspan>two</tspan></text></svg>'

    expect(extractSvg(svg)).toBe("one\ntwo")
  })

  it("keeps a positioned tspan's line whole when an entity splits its text", () => {
    const svg =
      '<svg><text><tspan x="0" y="10">Budget</tspan>' +
      '<tspan x="0" y="22">R&amp;D costs</tspan></text></svg>'

    expect(extractSvg(svg)).toBe("Budget\nR&D costs")
  })

  it("reads elements that carry a namespace prefix as SVG elements", () => {
    const svg =
      '<ns0:svg xmlns:ns0="http://www.w3.org/2000/svg"><ns0:metadata>image/svg+xml</ns0:metadata>' +
      "<ns0:text>Revenue</ns0:text><ns0:text>Costs</ns0:text></ns0:svg>"

    expect(extractSvg(svg)).toBe("Revenue\nCosts")
  })

  it("drops the base64 copy of the drawing that Illustrator stores in the file", () => {
    const svg =
      '<svg><i:pgf id="adobe_illustrator_pgf">eJzsvWmTHMeRIPq9</i:pgf>' +
      "<i:aipgf>H4sIAAAAAAAAA</i:aipgf><text>Harbour map</text></svg>"

    expect(extractSvg(svg)).toBe("Harbour map")
  })

  it("drops what a doctype's entity list leaves before the svg element", () => {
    const svg =
      '<!DOCTYPE svg [ <!ENTITY ns_svg "http://www.w3.org/2000/svg"> ]>' +
      "<svg><text>Harbour map</text></svg>"

    expect(extractSvg(svg)).toBe("Harbour map")
  })

  it("decodes HTML entities", () => {
    expect(extractSvg("<svg><text>A&nbsp;B &amp; C &#169;</text></svg>")).toBe("A B & C ©")
  })

  it("shows the text of HTML embedded in a foreignObject", () => {
    const svg =
      '<svg><switch><foreignObject><div xmlns="http://www.w3.org/1999/xhtml">' +
      "<div>Label A</div></div></foreignObject><text>Label A</text></switch></svg>"

    expect(extractSvg(svg)).toBe("Label A\nLabel A")
  })

  it("stops reading once the text reaches maxBytes", () => {
    const labels = Array.from({ length: 50 }, (_, index) => `<text>label ${index}</text>`).join("")

    // "label 0" is 7 bytes, and the next label adds a line break first
    expect(extractSvgText({ svg: `<svg>${labels}</svg>`, maxBytes: 12 })).toBe("label 0\nlabel 1")
  })

  it("extracts unclosed positioned tspans holding CDATA in time linear in their size, up to 1 MB", () => {
    const sizes = [250_000, 500_000, 1_000_000]
    // Two y values in turn, so each tspan starts a line by its own y
    const unclosedLinePair =
      '<tspan x="0" y="1">x<![CDATA[y]]>' + '<tspan x="0" y="2">x<![CDATA[y]]>'
    const buildUnclosedLines = (bytes: number): string => {
      return `<svg><text>${unclosedLinePair.repeat(Math.ceil(bytes / unclosedLinePair.length))}`
    }
    const pairCount = Math.ceil(1_000_000 / unclosedLinePair.length)

    expect(extractSvg(buildUnclosedLines(1_000_000))).toBe(
      Array.from({ length: pairCount }, () => "xy\nxy").join("\n"),
    )
    const medians = measureCpuMedians({
      sizes,
      prepareRun: (bytes) => {
        const svg = buildUnclosedLines(bytes)
        return () => {
          extractSvg(svg)
        }
      },
    })
    assertLinearGrowth({
      label: "unclosed positioned tspans",
      sizes,
      medians,
      floorMs: TIMING_FLOOR_MS,
    })
  }, 35_000)
})
