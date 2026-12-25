import { Meta } from '../../gi/ext';

export const SECTION_COLORS: [string, string][] = [
    ['Blue', '#62a0ea'],
    ['Green', '#57e389'],
    ['Yellow', '#f8e45c'],
    ['Orange', '#ffa348'],
    ['Red', '#ed333b'],
    ['Pink', '#dc8add'],
    ['Purple', '#9141ac'],
    ['Grey', '#9a9996'],
];

/** Some tabs of a tab bar, next to each other, with a name and a color */
export default interface TabSection {
    name: string;
    color: string;
    // only the active tab is shown, if it is one of them
    collapsed: boolean;
    windows: Set<Meta.Window>;
}

/** St ignores the alpha of #rrggbbaa */
export const buildSectionStyle = (color: string, alpha: number) => {
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(color.slice(i, i + 2), 16));
    return `background-color: rgba(${r}, ${g}, ${b}, ${alpha});`;
};
