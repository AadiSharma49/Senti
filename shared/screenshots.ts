/**
 * Where Sentinel keeps the screenshots you ask for.
 *
 * One name shared by the main process (which writes the files and opens the
 * folder) and the renderer (which tells you where they went), so the reply can
 * never name a folder that is different from the one on disk.
 */
export const SCREENSHOTS_FOLDER_NAME = 'Sentinel Screenshots'
