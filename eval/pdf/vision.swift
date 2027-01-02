// macOS-only comparison. Reads the synthetic rasters produced by scans.py.
import Foundation
import Vision
for arg in CommandLine.arguments.dropFirst() {
    let request = VNRecognizeTextRequest()
    request.recognitionLanguages = ["ru-RU", "en-US"]
    request.recognitionLevel = .accurate
    let start = Date()
    try VNImageRequestHandler(url: URL(fileURLWithPath: arg)).perform([request])
    let output = (request.results ?? []).compactMap { $0.topCandidates(1).first?.string }.joined(separator: " ")
    print(Int(1000 * Date().timeIntervalSince(start)),output)
}
