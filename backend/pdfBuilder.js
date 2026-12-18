const {
    PDFDocument,
    rgb,
    StandardFonts,
    PDFName,
    PDFDict,
    PDFArray,
    PDFRef,
    PDFStream,
    PDFSignature,
    PDFButton,
} = require('pdf-lib');
const fs = require('fs');
const path = require('path');

function refKey(ref) {
    return `${ref.objectNumber}:${ref.generationNumber}`;
}

function resolveInheritedFT(dict, context) {
    const visited = new Set();
    let current = dict instanceof PDFRef ? context.lookup(dict) : dict;
    while (current instanceof PDFDict && !visited.has(current)) {
        visited.add(current);
        const ftObj = context.lookup(current.get(PDFName.of('FT')));
        if (ftObj instanceof PDFName) {
            return ftObj;
        }
        const parentRef = current.get(PDFName.of('Parent'));
        if (!parentRef) break;
        current = context.lookup(parentRef);
    }
    return null;
}

function resolveInheritedFf(dict, context) {
    const visited = new Set();
    let current = dict instanceof PDFRef ? context.lookup(dict) : dict;
    while (current instanceof PDFDict && !visited.has(current)) {
        visited.add(current);
        const ffObj = context.lookup(current.get(PDFName.of('Ff')));
        if (ffObj && typeof ffObj.asNumber === 'function') {
            return ffObj.asNumber();
        }
        const parentRef = current.get(PDFName.of('Parent'));
        if (!parentRef) break;
        current = context.lookup(parentRef);
    }
    return 0;
}

function collectWidgetRefs(dictRef, dict, context, outSet, visited = new Set()) {
    if (!(dict instanceof PDFDict)) return;
    if (visited.has(dict) || (dictRef instanceof PDFRef && visited.has(dictRef))) return;
    visited.add(dict);
    if (dictRef instanceof PDFRef) visited.add(dictRef);

    const subtype = context.lookup(dict.get(PDFName.of('Subtype')));
    if (dictRef instanceof PDFRef && subtype === PDFName.of('Widget')) {
        outSet.add(dictRef);
    }

    const kidsObj = context.lookup(dict.get(PDFName.of('Kids')));
    if (kidsObj instanceof PDFArray) {
        for (let i = 0; i < kidsObj.size(); i++) {
            const kidItem = kidsObj.get(i);
            const kidRef = kidItem instanceof PDFRef ? kidItem : null;
            const kidDict = context.lookup(kidItem);
            if (kidDict instanceof PDFDict) {
                collectWidgetRefs(kidRef, kidDict, context, outSet, visited);
            } else if (kidRef) {
                outSet.add(kidRef);
            }
        }
    } else if (dictRef instanceof PDFRef) {
        outSet.add(dictRef);
    }
}

function removeMatchingAcroFormFields(doc, shouldRemoveField) {
    const context = doc.context;
    const widgetRefsToRemove = new Set();

    let predicate;
    if (typeof shouldRemoveField === 'function') {
        predicate = shouldRemoveField;
    } else if (shouldRemoveField instanceof PDFRef) {
        const targetKey = refKey(shouldRemoveField);
        predicate = (fieldRef) => fieldRef instanceof PDFRef && refKey(fieldRef) === targetKey;
        const targetDict = context.lookup(shouldRemoveField);
        if (targetDict instanceof PDFDict) {
            collectWidgetRefs(shouldRemoveField, targetDict, context, widgetRefsToRemove, new Set());
        } else {
            widgetRefsToRemove.add(shouldRemoveField);
        }
    } else {
        return widgetRefsToRemove;
    }

    const acroForm = context.lookup(doc.catalog.get(PDFName.of('AcroForm')));
    if (acroForm instanceof PDFDict) {
        const fieldsObj = context.lookup(acroForm.get(PDFName.of('Fields')));
        if (fieldsObj instanceof PDFArray) {
            const visited = new Set();
            const pruneArray = (pdfArray) => {
                if (visited.has(pdfArray)) return;
                visited.add(pdfArray);

                for (let i = pdfArray.size() - 1; i >= 0; i--) {
                    const item = pdfArray.get(i);
                    const itemRef = item instanceof PDFRef ? item : null;
                    const itemDict = context.lookup(item);

                    if (!(itemDict instanceof PDFDict)) {
                        if (itemRef) widgetRefsToRemove.add(itemRef);
                        pdfArray.remove(i);
                        continue;
                    }

                    if (predicate(itemRef, itemDict)) {
                        collectWidgetRefs(itemRef, itemDict, context, widgetRefsToRemove, new Set());
                        pdfArray.remove(i);
                        continue;
                    }

                    if (!visited.has(itemDict)) {
                        visited.add(itemDict);
                        const kidsObj = context.lookup(itemDict.get(PDFName.of('Kids')));
                        if (kidsObj instanceof PDFArray) {
                            const hadKids = kidsObj.size() > 0;
                            pruneArray(kidsObj);
                            if (hadKids && kidsObj.size() === 0) {
                                itemDict.delete(PDFName.of('Kids'));
                                const subtype = context.lookup(itemDict.get(PDFName.of('Subtype')));
                                if (subtype !== PDFName.of('Widget')) {
                                    if (itemRef) widgetRefsToRemove.add(itemRef);
                                    pdfArray.remove(i);
                                }
                            }
                        }
                    }
                }
            };
            pruneArray(fieldsObj);
        }
    }

    const widgetRefKeys = new Set();
    for (const ref of widgetRefsToRemove) {
        if (ref instanceof PDFRef) widgetRefKeys.add(refKey(ref));
    }

    const pages = doc.getPages();
    for (const page of pages) {
        const annotsObj = context.lookup(page.node.get(PDFName.of('Annots')));
        if (!(annotsObj instanceof PDFArray)) continue;

        for (let i = annotsObj.size() - 1; i >= 0; i--) {
            const annotItem = annotsObj.get(i);
            const annotRef = annotItem instanceof PDFRef ? annotItem : null;
            const annotDict = context.lookup(annotItem);

            if (!(annotDict instanceof PDFDict)) {
                annotsObj.remove(i);
                continue;
            }

            if (annotRef && widgetRefKeys.has(refKey(annotRef))) {
                annotsObj.remove(i);
            }
        }
    }

    return widgetRefsToRemove;
}

function stripStandaloneSignatureAnnots(doc) {
    const context = doc.context;
    const pages = doc.getPages();
    for (const page of pages) {
        const annotsObj = context.lookup(page.node.get(PDFName.of('Annots')));
        if (!(annotsObj instanceof PDFArray)) continue;

        for (let i = annotsObj.size() - 1; i >= 0; i--) {
            const annotItem = annotsObj.get(i);
            const annotDict = context.lookup(annotItem);
            if (!(annotDict instanceof PDFDict)) {
                annotsObj.remove(i);
                continue;
            }

            const ft = resolveInheritedFT(annotDict, context);
            if (ft === PDFName.of('Sig')) {
                annotsObj.remove(i);
                continue;
            }

            const vObj = context.lookup(annotDict.get(PDFName.of('V')));
            if (vObj instanceof PDFDict && context.lookup(vObj.get(PDFName.of('Type'))) === PDFName.of('Sig')) {
                annotsObj.remove(i);
            }
        }
    }
}

function hasValidNormalAppearance(dict, context) {
    if (!(dict instanceof PDFDict)) return false;
    const apObj = context.lookup(dict.get(PDFName.of('AP')));
    if (!(apObj instanceof PDFDict)) return false;
    const nObj = context.lookup(apObj.get(PDFName.of('N')));
    if (!nObj) return false;
    if (nObj instanceof PDFStream) return true;
    if (nObj instanceof PDFDict) {
        const entries = nObj.entries();
        if (entries.length === 0) return false;
        const asObj = context.lookup(dict.get(PDFName.of('AS')));
        if (asObj instanceof PDFName) {
            return context.lookup(nObj.get(asObj)) instanceof PDFStream;
        }
        return entries.some(([, val]) => context.lookup(val) instanceof PDFStream);
    }
    return false;
}

function isPushButtonDict(dict, context) {
    if (resolveInheritedFT(dict, context) !== PDFName.of('Btn')) return false;
    return (resolveInheritedFf(dict, context) & (1 << 16)) !== 0;
}

function hasValidFieldAppearances(dict, context, visited = new Set()) {
    if (!(dict instanceof PDFDict) || visited.has(dict)) return true;
    visited.add(dict);

    const kidsObj = context.lookup(dict.get(PDFName.of('Kids')));
    if (kidsObj instanceof PDFArray && kidsObj.size() > 0) {
        for (let i = 0; i < kidsObj.size(); i++) {
            const kidDict = context.lookup(kidsObj.get(i));
            if (!(kidDict instanceof PDFDict)) return false;
            if (!hasValidFieldAppearances(kidDict, context, visited)) return false;
        }
        return true;
    }

    return hasValidNormalAppearance(dict, context);
}

function applyReadOnlyFallback(pdfDoc, form) {
    const context = pdfDoc.context;

    try {
        const remainingFields = form.getFields();
        for (const field of remainingFields) {
            try {
                const dict = field.acroField && field.acroField.dict;
                if (dict instanceof PDFDict) {
                    const existingFfObj = context.lookup(dict.get(PDFName.of('Ff')));
                    const existingFf = existingFfObj && typeof existingFfObj.asNumber === 'function'
                        ? existingFfObj.asNumber()
                        : 0;
                    dict.set(PDFName.of('Ff'), context.obj((existingFf || 0) | 1));
                }
            } catch (_) {}
            try {
                field.enableReadOnly();
            } catch (_) {}
        }
    } catch (_) {}

    const acroForm = context.lookup(pdfDoc.catalog.get(PDFName.of('AcroForm')));
    if (!(acroForm instanceof PDFDict)) return;
    const fieldsObj = context.lookup(acroForm.get(PDFName.of('Fields')));
    if (!(fieldsObj instanceof PDFArray)) return;

    const visited = new Set();
    const walk = (arr) => {
        if (visited.has(arr)) return;
        visited.add(arr);
        for (let i = 0; i < arr.size(); i++) {
            const itemDict = context.lookup(arr.get(i));
            if (!(itemDict instanceof PDFDict) || visited.has(itemDict)) continue;
            visited.add(itemDict);

            if (resolveInheritedFT(itemDict, context)) {
                const existingFfObj = context.lookup(itemDict.get(PDFName.of('Ff')));
                const existingFf = existingFfObj && typeof existingFfObj.asNumber === 'function'
                    ? existingFfObj.asNumber()
                    : 0;
                itemDict.set(PDFName.of('Ff'), context.obj((existingFf || 0) | 1));
            }

            const kidsObj = context.lookup(itemDict.get(PDFName.of('Kids')));
            if (kidsObj instanceof PDFArray) {
                walk(kidsObj);
            }
        }
    };
    walk(fieldsObj);
}

function stripSignaturesAndFlatten(pdfDoc, { isEsf = false } = {}) {
    const context = pdfDoc.context;
    const label = isEsf ? 'ESF' : 'Research PDF';

    const acroFormObj = context.lookup(pdfDoc.catalog.get(PDFName.of('AcroForm')));
    const acroForm = acroFormObj instanceof PDFDict ? acroFormObj : null;

    if (acroForm) {
        acroForm.delete(PDFName.of('XFA'));
        acroForm.delete(PDFName.of('SigFlags'));
    }
    pdfDoc.catalog.delete(PDFName.of('Perms'));

    const sigFieldRefKeys = new Set();
    if (acroForm) {
        try {
            const form = pdfDoc.getForm();
            for (const field of form.getFields()) {
                if (field instanceof PDFSignature && field.ref instanceof PDFRef) {
                    sigFieldRefKeys.add(refKey(field.ref));
                }
            }
        } catch (_) {}
    }

    removeMatchingAcroFormFields(pdfDoc, (fieldRef, fieldDict) => {
        if (fieldRef && sigFieldRefKeys.has(refKey(fieldRef))) return true;
        return resolveInheritedFT(fieldDict, context) === PDFName.of('Sig');
    });

    stripStandaloneSignatureAnnots(pdfDoc);

    if (!acroForm) return;
    const fieldsObj = context.lookup(acroForm.get(PDFName.of('Fields')));
    if (!(fieldsObj instanceof PDFArray) || fieldsObj.size() === 0) return;

    const brokenButtonRefKeys = new Set();
    try {
        const form = pdfDoc.getForm();
        for (const field of form.getFields()) {
            if (field instanceof PDFButton) {
                const widgets = field.acroField.getWidgets();
                const isBroken = widgets.length === 0 || widgets.some((w) => !hasValidNormalAppearance(w.dict, context));
                if (isBroken && field.ref instanceof PDFRef) {
                    brokenButtonRefKeys.add(refKey(field.ref));
                }
            }
        }
    } catch (_) {}

    removeMatchingAcroFormFields(pdfDoc, (fieldRef, fieldDict) => {
        if (fieldRef && brokenButtonRefKeys.has(refKey(fieldRef))) return true;
        return isPushButtonDict(fieldDict, context) && !hasValidFieldAppearances(fieldDict, context);
    });

    const remainingFieldsObj = context.lookup(acroForm.get(PDFName.of('Fields')));
    if (!(remainingFieldsObj instanceof PDFArray) || remainingFieldsObj.size() === 0) return;

    const form = pdfDoc.getForm();
    try {
        form.flatten({ updateFieldAppearances: false });
    } catch (flattenError) {
        console.warn(`[Warning] ${label} form.flatten() failed (${flattenError.message}); applying non-destructive ReadOnly fallback.`);
        applyReadOnlyFallback(pdfDoc, form);
    }
}

async function buildConditionPacket(esfPath, researchPdfPaths, outputPath, vetName, condition, ssn, sigPath) {
    try {
        // Load the ESF
        const esfBytes = fs.readFileSync(esfPath);
        const esfDoc = await PDFDocument.load(esfBytes, { ignoreEncryption: true });
        
        try {
            const form = esfDoc.getForm();
            const esfFont = await esfDoc.embedFont(StandardFonts.Helvetica);

            try { form.getCheckBox('F[0].#subform[1].#field[66]').check(); } catch (e) {}
            try {
                const otherField = form.getTextField('F[0].#subform[1].Other_Describe[0]');
                otherField.setText(`${condition} Research Document Attached`);
                try { otherField.updateAppearances(esfFont); } catch (_) {}
            } catch (e) {}

            // Set Date Signed (Convert to US Eastern Time)
            const today = new Date();
            const usDateString = new Intl.DateTimeFormat('en-US', {
                timeZone: 'America/New_York',
                month: '2-digit',
                day: '2-digit',
                year: 'numeric'
            }).format(today);

            // usDateString format: "MM/DD/YYYY"
            const [mm, dd, yyyy] = usDateString.split('/');

            // Fill ONLY the 19B signature date field (index 2) and update only modified field appearances
            const dateSignedFields = [
                [`F[0].#subform[1].Date_Signed_Month[2]`, mm],
                [`F[0].#subform[1].Date_Signed_Day[2]`, dd],
                [`F[0].#subform[1].Date_Signed_Year[2]`, yyyy],
            ];
            for (const [fieldName, val] of dateSignedFields) {
                try {
                    const tf = form.getTextField(fieldName);
                    tf.setText(val);
                    try { tf.updateAppearances(esfFont); } catch (_) {}
                } catch (e) {}
            }

            // Embed Signature
            if (sigPath && fs.existsSync(sigPath)) {
                try {
                    const pages = esfDoc.getPages();
                    if (pages.length > 1) {
                        const sigBytes = fs.readFileSync(sigPath);
                        let sigImage;
                        if (sigPath.toLowerCase().endsWith('.png')) {
                            sigImage = await esfDoc.embedPng(sigBytes);
                        } else if (sigPath.toLowerCase().match(/\.jpe?g$/)) {
                            sigImage = await esfDoc.embedJpg(sigBytes);
                        }

                        if (sigImage) {
                            // Target Box 19A roughly: x=30, y=155, width=276, height=24
                            // Scale height to ~35 for realistic overflow, calculate width proportionally
                            const scaledDims = sigImage.scaleToFit(999, 35);
                            
                            // Center horizontally in the 276px wide box
                            const boxX = 30;
                            const boxWidth = 276;
                            const boxY = 155;
                            const centeredX = boxX + (boxWidth / 2) - (scaledDims.width / 2);

                            pages[1].drawImage(sigImage, {
                                x: centeredX,
                                y: boxY - 5, // slightly lower to look like it sits on the line
                                width: scaledDims.width,
                                height: scaledDims.height
                            });
                        }
                    }
                } catch(e) {
                    console.log(`[Note] Failed to embed signature: ${e.message}`);
                }
            }

            // Forcefully draw an 'X' over the checkbox's exact coordinates to ensure visibility.
            // Do this BEFORE flatten() because if flatten() throws an error, it corrupts and deletes fields!
            try {
                const pages = esfDoc.getPages();
                if (pages.length > 1) { // Form 20-10208 is 2 pages, box is on page 2
                    const checkboxField = form.getCheckBox('F[0].#subform[1].#field[66]');
                    const checkboxWidget = checkboxField.acroField.getWidgets()[0];
                    if (checkboxWidget) {
                        const rect = checkboxWidget.getRectangle();
                        pages[1].drawText('X', {
                            x: rect.x + 1.5,
                            y: rect.y + 1,
                            size: 9,
                            color: rgb(0, 0, 0)
                        });
                        // Remove the field via low-level helper (bypassing form.removeField) so its background doesn't obscure our drawn text
                        removeMatchingAcroFormFields(esfDoc, checkboxField.ref);
                    }
                }
            } catch(e) {
                console.log(`[Note] Failed to draw checkbox X: ${e.message}`);
            }
        } catch (e) {
            console.log(`[Note] Failed to fill ESF form fields dynamically: ${e.message}`);
        }

        // Low-level signature stripping, broken pushbutton pruning, and resilient flattening
        try {
            stripSignaturesAndFlatten(esfDoc, { isEsf: true });
        } catch (e) {
            console.log(`[Note] Failed to strip signatures and flatten ESF: ${e.message}`);
        }

        // Create the final merged document
        const finalDoc = await PDFDocument.create();
        
        // Copy ESF pages
        const copiedEsfPages = await finalDoc.copyPages(esfDoc, esfDoc.getPageIndices());
        copiedEsfPages.forEach((page) => finalDoc.addPage(page));
        const esfPagesCount = copiedEsfPages.length;

        // Copy Research PDFs
        for (const pdfPath of researchPdfPaths) {
            if (fs.existsSync(pdfPath)) {
                const pdfBytes = fs.readFileSync(pdfPath);
                const pdfDoc = await PDFDocument.load(pdfBytes, { ignoreEncryption: true });
                try {
                    stripSignaturesAndFlatten(pdfDoc, { isEsf: false });
                } catch (e) {
                    console.log(`[Note] Failed to strip signatures and flatten research PDF (${path.basename(pdfPath)}): ${e.message}`);
                }
                const copiedPages = await finalDoc.copyPages(pdfDoc, pdfDoc.getPageIndices());
                copiedPages.forEach((page) => finalDoc.addPage(page));
            }
        }

        // Format Header Text
        const cleanName = (vetName || "UNKNOWN").trim();
        
        // Ensure SSN is formatted as XXX XX XXXX
        const ssnDigits = (ssn || '000000000').replace(/\D/g, '');
        const formattedSsn = ssnDigits.length === 9 
            ? `${ssnDigits.slice(0,3)} ${ssnDigits.slice(3,5)} ${ssnDigits.slice(5,9)}` 
            : ssn;
        
        const headerText = `${cleanName} | SSN: ${formattedSsn}`;

        // Embed a standard font to measure text width
        const font = await finalDoc.embedFont(StandardFonts.Helvetica);
        const fontSize = 10;
        const textWidth = font.widthOfTextAtSize(headerText, fontSize);

        // Add Header to Research PDFs (Skip ESF pages)
        const totalPages = finalDoc.getPageCount();
        for (let i = esfPagesCount; i < totalPages; i++) {
            const p = finalDoc.getPage(i);
            const { width, height } = p.getSize();
            // Half the spacing to the top (was height - 30 -> height - 15)
            // Exactly 30 points from the right edge, calculating based on string width
            p.drawText(headerText, {
                x: width - textWidth - 30,
                y: height - 15,
                size: fontSize,
                font: font,
                color: rgb(0, 0, 0)
            });
        }

        // Save the merged document
        const mergedPdfBytes = await finalDoc.save();
        fs.writeFileSync(outputPath, mergedPdfBytes);
        
        return true;
    } catch (error) {
        console.error(`Failed to build packet for ${condition}:`, error);
        return false;
    }
}

module.exports = { buildConditionPacket };
