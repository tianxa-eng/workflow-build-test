import Foundation
import LocalAuthentication
let context = LAContext()
let done = DispatchSemaphore(value: 0)
context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: "sign test data") { ok, error in
    print(ok ? "RESULT ok" : "RESULT failed \(String(describing: error))")
    done.signal()
}
done.wait()
