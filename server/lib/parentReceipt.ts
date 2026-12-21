import PDFDocument from "pdfkit";
import path from "node:path";

export function pdfReceipt(lines: string[]): Promise<Buffer> {
  return new Promise((resolve,reject) => {
    const dir = path.join(__dirname, "../assets/billing");
    const doc = new PDFDocument({size:"A4", margin:48, font:path.join(dir,"Inter-Regular.ttf")});
    const chunks: Buffer[] = [];
    doc.on("data", chunk => chunks.push(chunk));
    doc.on("error", reject);
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.registerFont("regular", path.join(dir,"Inter-Regular.ttf"));
    doc.registerFont("bold", path.join(dir,"Inter-Bold.ttf"));
    for (const [index,line] of lines.entries()) {
      const amount = line.startsWith("Amount paid:");
      doc.font(index === 0 || amount ? "bold" : "regular")
        .fontSize(index === 0 ? 18 : amount ? 14 : 11)
        .fillColor(index === 0 || amount ? "#07552b" : "#183525")
        .text(line, {lineGap:3, features:["tnum"]})
        .moveDown(0.7);
    }
    doc.end();
  });
}
