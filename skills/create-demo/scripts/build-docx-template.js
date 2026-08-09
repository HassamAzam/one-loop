const fs = require('fs');
const path = require('path');
const { Document, Packer, Paragraph, TextRun, ImageRun, HeadingLevel, AlignmentType,
        ExternalHyperlink, PageBreak, PageOrientation, LevelFormat } = require('docx');

const SHOTS = path.join(__dirname, 'demo-shots');
const img = name => fs.readdirSync(SHOTS).find(f => f.startsWith(name) && !f.includes('rejected-2026'));

const steps = [
  ['step1-open-invoice', 'Step 1 — Open the invoice',
   'On Invoices › Dashboard, the FullStack team's June 2026 invoice is in "Ready to be Sent" state. Click the edit (pencil) icon next to the month header to open the invoice.'],
  ['step2-send-email-button', 'Step 2 — Click SEND EMAIL',
   'The invoice detail opens with all amounts. The Send Email button (enabled only for completed, unsent invoices — unchanged behaviour) opens the email compose dialog.'],
  ['step3-attach-files-link', 'Step 3 — The new "Attach Files" control',
   'The Invoice Email dialog is prefilled with receivers, CC, subject and body as before. New in this release: the Attach Files link with a helper line stating the supported types (PDF, XLSX, CSV, DOC, DOCX, JPG, JPEG, PNG, HEIC) and the limits (up to 10 files, max 25 MB per file and in total).'],
  ['step4-files-attached', 'Step 4 — Files attached, removable',
   'A PDF, an XLSX and a CSV were selected. Each appears as a row with its size and a blue ✕ to remove it before sending.'],
  ['step5-invalid-file-rejected-v2', 'Step 5 — Unsupported files are rejected',
   'Attempting to attach a .txt file shows an error toaster listing the allowed types — the file is never added to the list. Oversized files and more than 10 files are rejected the same way, and the backend enforces identical rules server-side.'],
  ['step6-send', 'Step 6 — Send',
   'The CSV was removed via its ✕. Clicking SEND converts the remaining files in the browser and sends one email carrying the invoice PDF plus both additional attachments.'],
  ['step7-sent', 'Step 7 — Invoice marked [ Sent ]',
   'The dialogs close and the dashboard header now shows June 2026 [ Sent ] — the email went out with the invoice PDF and the two attached files, and the invoice status updated exactly as in the existing flow.'],
];

const children = [
  new Paragraph({ heading: HeadingLevel.HEADING_1, children: [new TextRun('Invoice Emails — Additional File Attachments')] }),
  new Paragraph({ children: [
    new TextRun({ text: 'Ticket: ', bold: true }),
    new ExternalHyperlink({ children: [new TextRun({ text: '#8461 — Additional file attachments along with invoice in invoice module', style: 'Hyperlink' })], link: 'https://gitlab.arbisoft.com/arbisoft/erp/-/work_items/8461' }),
  ]}),
  new Paragraph({ children: [
    new TextRun({ text: 'Merge request: ', bold: true }),
    new ExternalHyperlink({ children: [new TextRun({ text: '!10743 — Allow Additional File Attachments on Invoice Emails (#8461)', style: 'Hyperlink' })], link: 'https://gitlab.arbisoft.com/arbisoft/erp/-/merge_requests/10743' }),
  ]}),
  new Paragraph({ children: [new TextRun({ text: 'Recorded 9 July 2026 on a local instance of branch hassam/invoice-email-attachments. Red arrows mark where each click happens. Outbound mail was disabled locally, so no real email left the machine.', italics: true, size: 20 })] }),
  new Paragraph({ children: [] }),
];

for (const [file, title, caption] of steps) {
  const f = img(file);
  children.push(
    new Paragraph({ heading: HeadingLevel.HEADING_2, pageBreakBefore: true, children: [new TextRun(title)] }),
    new Paragraph({ children: [new TextRun({ text: caption, size: 22 })] }),
    new Paragraph({ alignment: AlignmentType.CENTER, children: [new ImageRun({
      type: 'png',
      data: fs.readFileSync(path.join(SHOTS, f)),
      transformation: { width: 830, height: 519 },
      altText: { title, description: caption, name: file },
    })] }),
  );
}

const doc = new Document({
  styles: {
    default: { document: { run: { font: 'Arial', size: 24 } } },
    paragraphStyles: [
      { id: 'Heading1', name: 'Heading 1', basedOn: 'Normal', next: 'Normal', quickFormat: true,
        run: { size: 40, bold: true, font: 'Arial' }, paragraph: { spacing: { before: 240, after: 200 }, outlineLevel: 0 } },
      { id: 'Heading2', name: 'Heading 2', basedOn: 'Normal', next: 'Normal', quickFormat: true,
        run: { size: 30, bold: true, font: 'Arial', color: '1a5276' }, paragraph: { spacing: { before: 200, after: 120 }, outlineLevel: 1 } },
    ],
  },
  sections: [{
    properties: { page: {
      size: { width: 12240, height: 15840, orientation: PageOrientation.LANDSCAPE },
      margin: { top: 720, right: 720, bottom: 720, left: 720 },
    } },
    children,
  }],
});

Packer.toBuffer(doc).then(buffer => {
  const out = path.join(__dirname, 'Invoice-Email-Attachments-Demo-8461.docx');
  fs.writeFileSync(out, buffer);
  console.log('written:', out, buffer.length, 'bytes');
});
