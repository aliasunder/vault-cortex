/** Which addresses the dashboard answers at, and which section stands at each. */

import type { DashboardSection, SectionRequest } from "./dashboard-section.js"

const DASHBOARD_PATH = "/dashboard"

/** Below a dashboard's address, the page that signs browsers out. */
export const SIGN_OUT_SUB_PATH = "/sign-out"

type OpenedSection = { section: DashboardSection } & Pick<SectionRequest, "sectionPath" | "subPath">

/** An address at which the dashboard answers, with everything below it. */
export type DashboardAddress = {
  basePath: string
  /** Where somebody who opens `basePath` goes on to, for one with nothing of its own. */
  firstSectionPath?: string
  /** The sections its header links to. */
  linkedSections: ReadonlyArray<{ section: DashboardSection; path: string }>
  /** Where its section is now, for an address from before the dashboard. */
  movedTo?: string
  /** What stands at a path below `basePath`, "/" being `basePath` itself. */
  findSection: (path: string) => OpenedSection | undefined
}

const toSectionPath = ({ slug }: DashboardSection): string => `${DASHBOARD_PATH}/${slug}`

/** An address from before the dashboard. It answers by itself, with no link to another
 *  section, because a gateway that was set up before the dashboard opens nothing else. */
const createFormerAddress = (section: DashboardSection, formerPath: string): DashboardAddress => ({
  basePath: formerPath,
  linkedSections: [],
  movedTo: toSectionPath(section),
  findSection: (path) => ({ section, sectionPath: formerPath, subPath: path }),
})

/** No address at all while every section is off. */
export const listDashboardAddresses = (
  sections: ReadonlyArray<DashboardSection>,
): DashboardAddress[] => {
  const sectionsOn = sections.filter(({ isOn }) => isOn)
  const [firstSection] = sectionsOn

  if (!firstSection) return []

  const findSection = (path: string): OpenedSection | undefined => {
    // "/sign-ins/x" is the slug "sign-ins" and the sub-path "/x". "/sign-ins" has the
    // sub-path "/".
    const [, slug, ...pathBelow] = path.split("/")
    const section = sectionsOn.find((candidate) => candidate.slug === slug)

    if (!section) return undefined
    const subPath = `/${pathBelow.join("/")}`
    return { section, sectionPath: toSectionPath(section), subPath }
  }

  const dashboardAddress: DashboardAddress = {
    basePath: DASHBOARD_PATH,
    firstSectionPath: toSectionPath(firstSection),
    linkedSections: sectionsOn.map((section) => ({ section, path: toSectionPath(section) })),
    findSection,
  }

  const formerAddresses = sectionsOn.flatMap((section) => {
    return section.formerPath ? [createFormerAddress(section, section.formerPath)] : []
  })
  return [dashboardAddress, ...formerAddresses]
}
