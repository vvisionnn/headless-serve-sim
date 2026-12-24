#import <Foundation/Foundation.h>
#include <mach/mach_time.h>
#include <math.h>

typedef struct __IOHIDEvent *IOHIDEventRef;
typedef struct __IOHIDEventSystemClient *IOHIDEventSystemClientRef;
typedef struct __IOHIDServiceClient *IOHIDServiceClientRef;

extern IOHIDEventSystemClientRef IOHIDEventSystemClientCreateWithType(CFAllocatorRef, int, CFDictionaryRef);
extern CFArrayRef IOHIDEventSystemClientCopyServices(IOHIDEventSystemClientRef);
extern CFTypeRef IOHIDServiceClientCopyProperty(IOHIDServiceClientRef, CFStringRef);
extern IOHIDEventRef IOHIDServiceClientCopyEvent(IOHIDServiceClientRef, uint32_t, IOHIDEventRef, uint32_t);
extern uint32_t IOHIDEventGetType(IOHIDEventRef);
extern double IOHIDEventGetFloatValue(IOHIDEventRef, uint32_t);
extern uint64_t IOHIDEventGetTimeStamp(IOHIDEventRef);

enum {
    kSimHingeVendorPageMin = 0xFF00,
    kSimHingeUsagePage = 0xFF0C,
    kSimHingeUsage = 0x21,
    kSimHingeEventType = 44,
};

static BOOL simCFNumberValue(CFTypeRef value, long long *out) {
    if (!value || CFGetTypeID(value) != CFNumberGetTypeID()) return NO;
    return CFNumberGetValue((CFNumberRef)value, kCFNumberLongLongType, out);
}

static BOOL simServiceCopyNumber(IOHIDServiceClientRef service, CFStringRef key, long long *out) {
    CFTypeRef property = IOHIDServiceClientCopyProperty(service, key);
    if (!property) return NO;
    BOOL ok = simCFNumberValue(property, out);
    CFRelease(property);
    return ok;
}

static BOOL simServiceHasUsagePair(IOHIDServiceClientRef service, long long expectedPage, long long expectedUsage) {
    long long page = 0, usage = 0;
    if (simServiceCopyNumber(service, CFSTR("PrimaryUsagePage"), &page) &&
        simServiceCopyNumber(service, CFSTR("PrimaryUsage"), &usage) &&
        page == expectedPage && usage == expectedUsage) {
        return YES;
    }
    CFTypeRef pairs = IOHIDServiceClientCopyProperty(service, CFSTR("DeviceUsagePairs"));
    if (!pairs) return NO;
    BOOL match = NO;
    if (CFGetTypeID(pairs) == CFArrayGetTypeID()) {
        CFArrayRef array = (CFArrayRef)pairs;
        for (CFIndex i = 0; i < CFArrayGetCount(array); i++) {
            CFTypeRef item = CFArrayGetValueAtIndex(array, i);
            if (!item || CFGetTypeID(item) != CFDictionaryGetTypeID()) continue;
            CFDictionaryRef dict = (CFDictionaryRef)item;
            long long pairPage = 0, pairUsage = 0;
            if (simCFNumberValue(CFDictionaryGetValue(dict, CFSTR("DeviceUsagePage")), &pairPage) &&
                simCFNumberValue(CFDictionaryGetValue(dict, CFSTR("DeviceUsage")), &pairUsage) &&
                pairPage == expectedPage && pairUsage == expectedUsage) {
                match = YES;
                break;
            }
        }
    }
    CFRelease(pairs);
    return match;
}

static BOOL simServiceHasVendorUsagePage(IOHIDServiceClientRef service) {
    long long page = 0;
    if (simServiceCopyNumber(service, CFSTR("PrimaryUsagePage"), &page) && page >= kSimHingeVendorPageMin) {
        return YES;
    }
    CFTypeRef pairs = IOHIDServiceClientCopyProperty(service, CFSTR("DeviceUsagePairs"));
    if (!pairs) return NO;
    BOOL match = NO;
    if (CFGetTypeID(pairs) == CFArrayGetTypeID()) {
        CFArrayRef array = (CFArrayRef)pairs;
        for (CFIndex i = 0; i < CFArrayGetCount(array); i++) {
            CFTypeRef item = CFArrayGetValueAtIndex(array, i);
            if (!item || CFGetTypeID(item) != CFDictionaryGetTypeID()) continue;
            long long pairPage = 0;
            if (simCFNumberValue(CFDictionaryGetValue((CFDictionaryRef)item, CFSTR("DeviceUsagePage")), &pairPage) &&
                pairPage >= kSimHingeVendorPageMin) {
                match = YES;
                break;
            }
        }
    }
    CFRelease(pairs);
    return match;
}

static BOOL simIsPrimaryHingeService(IOHIDServiceClientRef service) {
    if (!service) return NO;
    CFTypeRef product = IOHIDServiceClientCopyProperty(service, CFSTR("Product"));
    BOOL match = NO;
    if (product) {
        if (CFGetTypeID(product) == CFStringGetTypeID()) {
            CFStringRef name = (CFStringRef)product;
            match = CFStringHasPrefix(name, CFSTR("CoreMotion_")) && CFStringHasSuffix(name, CFSTR("_Crane"));
        }
        CFRelease(product);
    }
    if (match) return YES;
    return simServiceHasUsagePair(service, kSimHingeUsagePage, kSimHingeUsage);
}

static BOOL simIsFallbackHingeCandidate(IOHIDServiceClientRef service) {
    if (!service) return NO;
    if (simServiceHasVendorUsagePage(service)) return YES;
    CFTypeRef transport = IOHIDServiceClientCopyProperty(service, CFSTR("Transport"));
    BOOL isVirtual = NO;
    if (transport) {
        isVirtual = CFGetTypeID(transport) == CFStringGetTypeID() &&
            CFEqual((CFStringRef)transport, CFSTR("Virtual"));
        CFRelease(transport);
    }
    if (isVirtual) return YES;
    CFTypeRef product = IOHIDServiceClientCopyProperty(service, CFSTR("Product"));
    BOOL isCoreMotion = NO;
    if (product) {
        isCoreMotion = CFGetTypeID(product) == CFStringGetTypeID() &&
            CFStringHasPrefix((CFStringRef)product, CFSTR("CoreMotion_"));
        CFRelease(product);
    }
    return isCoreMotion;
}

static NSNumber *simReadAngleFromService(IOHIDServiceClientRef service, NSNumber **ageMs) {
    IOHIDEventRef event = IOHIDServiceClientCopyEvent(service, kSimHingeEventType, NULL, 0);
    if (!event) return nil;
    NSNumber *angle = nil;
    if (IOHIDEventGetType(event) == kSimHingeEventType) {
        double value = IOHIDEventGetFloatValue(event, (kSimHingeEventType << 16) | 1);
        if (isfinite(value) && value >= 0 && value <= 180) {
            angle = @(value);
            if (ageMs) {
                uint64_t stamp = IOHIDEventGetTimeStamp(event), now = mach_absolute_time();
                mach_timebase_info_data_t timebase;
                mach_timebase_info(&timebase);
                if (stamp && stamp <= now)
                    *ageMs = @((double)(now - stamp) * timebase.numer / timebase.denom / 1e6);
            }
        }
    }
    CFRelease(event);
    return angle;
}

static NSNumber *simReadHingeAngle(IOHIDEventSystemClientRef client, NSNumber **ageMs) {
    if (!client) return nil;
    CFArrayRef services = IOHIDEventSystemClientCopyServices(client);
    if (!services) return nil;
    CFIndex count = CFArrayGetCount(services);
    NSNumber *angle = nil;
    for (CFIndex i = 0; i < count; i++) {
        IOHIDServiceClientRef service = (IOHIDServiceClientRef)CFArrayGetValueAtIndex(services, i);
        if (!simIsPrimaryHingeService(service)) continue;
        angle = simReadAngleFromService(service, ageMs);
        if (angle) break;
    }
    if (!angle) {
        for (CFIndex i = 0; i < count; i++) {
            IOHIDServiceClientRef service = (IOHIDServiceClientRef)CFArrayGetValueAtIndex(services, i);
            if (simIsPrimaryHingeService(service) || !simIsFallbackHingeCandidate(service)) continue;
            angle = simReadAngleFromService(service, ageMs);
            if (angle) break;
        }
    }
    CFRelease(services);
    return angle;
}
