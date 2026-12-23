import pdfMake from 'pdfmake/build/pdfmake';
import { FONT, type Composed } from '../shared/chart/still';
import type { ReportData } from './data';
import { definition, type Paper } from './definition';
import { FONT_FILES } from './fonts';

const REGULAR = 'NotoSans-Regular.ttf';
const BOLD = 'NotoSans-Bold.ttf';

pdfMake.addVirtualFileSystem(FONT_FILES);
pdfMake.setFonts({ [FONT]: { normal: REGULAR, bold: BOLD, italics: REGULAR, bolditalics: BOLD } });
// A report is made from what is already loaded: a title must never make pdfmake fetch or read a file.
pdfMake.setUrlAccessPolicy(() => false);
pdfMake.localAccessPolicy = () => false;

export function makePdf(data: ReportData, charts: readonly Composed[], paper: Paper): Promise<Uint8Array<ArrayBuffer>> {
  return pdfMake.createPdf(definition(data, charts, paper)).getBuffer();
}
