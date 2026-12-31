/** A canvas in the layout Obsidian saves, from each node's own fields. Every node
 *  gets the ID, place and size it needs to be read as one. */
export const formatCanvas = (nodeFields: readonly string[]): string => {
  const nodeLines = nodeFields.map((fields, index) => {
    return `\t\t{"id":"n${index}","x":0,"y":0,"width":200,"height":100,${fields}}`
  })
  return `{\n\t"nodes":[\n${nodeLines.join(",\n")}\n\t],\n\t"edges":[]\n}`
}
