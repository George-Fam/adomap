// Only what the report uses; @types/pdfmake would bring the types of Node into the page.
declare module 'pdfmake/build/pdfmake' {
  interface PdfMake {
    addVirtualFileSystem(files: Record<string, string>): void;
    setFonts(fonts: Record<string, Record<'normal' | 'bold' | 'italics' | 'bolditalics', string>>): void;
    setUrlAccessPolicy(allow: (url: string) => boolean): void;
    localAccessPolicy: (path: string) => boolean;
    createPdf(definition: object): { getBuffer(): Promise<Uint8Array<ArrayBuffer>> };
  }
  const pdfMake: PdfMake;
  export default pdfMake;
}
