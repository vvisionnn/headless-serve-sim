#define main displayObserverMain
#import "../Sources/SimDeviceMotion/sim-display-observer.m"
#undef main

typedef struct {
    NSDictionary *properties;
    uint32_t eventType;
    double angle;
    BOOL hasEvent;
} FakeService;

static NSArray<NSValue *> *fakeServices;

CFArrayRef IOHIDEventSystemClientCopyServices(IOHIDEventSystemClientRef client) {
    if (!fakeServices) return NULL;
    CFMutableArrayRef array = CFArrayCreateMutable(NULL, (CFIndex)fakeServices.count, NULL);
    for (NSValue *v in fakeServices) CFArrayAppendValue(array, v.pointerValue);
    return array;
}

CFTypeRef IOHIDServiceClientCopyProperty(IOHIDServiceClientRef service, CFStringRef key) {
    FakeService *fake = (FakeService *)service;
    id value = fake->properties[(__bridge NSString *)key];
    return value ? CFBridgingRetain(value) : NULL;
}

IOHIDEventRef IOHIDServiceClientCopyEvent(IOHIDServiceClientRef service, uint32_t type, IOHIDEventRef matching, uint32_t options) {
    FakeService *fake = (FakeService *)service;
    if (!fake->hasEvent) return NULL;
    return (IOHIDEventRef)CFDataCreate(NULL, (const UInt8 *)fake, sizeof(FakeService));
}

static const FakeService *eventPayload(IOHIDEventRef event) {
    return (const FakeService *)CFDataGetBytePtr((CFDataRef)event);
}

uint32_t IOHIDEventGetType(IOHIDEventRef event) { return eventPayload(event)->eventType; }
double IOHIDEventGetFloatValue(IOHIDEventRef event, uint32_t field) {
    return field == ((44 << 16) | 1) ? eventPayload(event)->angle : NAN;
}
uint64_t IOHIDEventGetTimeStamp(IOHIDEventRef event) { return 0; }

static void setServices(FakeService *items, size_t count) {
    NSMutableArray<NSValue *> *list = [NSMutableArray arrayWithCapacity:count];
    for (size_t i = 0; i < count; i++) [list addObject:[NSValue valueWithPointer:&items[i]]];
    fakeServices = list;
}

int main(void) {
    @autoreleasepool {
        IOHIDEventSystemClientRef client = (IOHIDEventSystemClientRef)0x1;

        // 1. iOS 27.0-27.2 legacy CoreMotion_DeviceStateRelay_Crane
        FakeService legacy[] = {{
            .properties = @{@"Product": @"CoreMotion_DeviceStateRelay_Crane"},
            .eventType = 44, .angle = 135.0, .hasEvent = YES,
        }};
        setServices(legacy, 1);
        NSNumber *angle = readHinge(client);
        NSCAssert(angle && fabs(angle.doubleValue - 135.0) < 1e-6, @"legacy DeviceStateRelay_Crane must be read");

        // 2. iOS 27.3 CoreMotion_MagicPoseRelay_Crane
        FakeService ios273[] = {
            {
                .properties = @{@"Product": @"CoreMotion_MagicPoseRelay_MagicPoseVirtual", @"PrimaryUsagePage": @0xFF0C, @"PrimaryUsage": @0x22},
                .eventType = 1, .angle = 0.0, .hasEvent = YES,
            },
            {
                .properties = @{@"Product": @"CoreMotion_MagicPoseRelay_Crane", @"PrimaryUsagePage": @0xFF0C, @"PrimaryUsage": @0x21},
                .eventType = 44, .angle = 177.25, .hasEvent = YES,
            },
        };
        setServices(ios273, 2);
        angle = readHinge(client);
        NSCAssert(angle && fabs(angle.doubleValue - 177.25) < 1e-6, @"iOS 27.3 MagicPoseRelay_Crane must be read, got %@", angle);

        // 3. Matching service returning non-44 event type must NOT return bogus angle and must continue scanning
        FakeService wrongTypeThenValid[] = {
            {
                .properties = @{@"Product": @"CoreMotion_MagicPoseRelay_Crane", @"PrimaryUsagePage": @0xFF0C, @"PrimaryUsage": @0x21},
                .eventType = 1, .angle = 12.0, .hasEvent = YES,
            },
            {
                .properties = @{@"Product": @"CoreMotion_MagicPoseRelay_Crane", @"PrimaryUsagePage": @0xFF0C, @"PrimaryUsage": @0x21},
                .eventType = 44, .angle = 60.0, .hasEvent = YES,
            },
        };
        setServices(wrongTypeThenValid, 2);
        angle = readHinge(client);
        NSCAssert(angle && fabs(angle.doubleValue - 60.0) < 1e-6, @"must reject non-type-44 event and continue scanning, got %@", angle);

        // 4. Future renamed product with hinge usage pair 0xFF0C:0x21
        FakeService usageOnly[] = {{
            .properties = @{@"Product": @"CoreMotion_Future_Sensor", @"PrimaryUsagePage": @0xFF0C, @"PrimaryUsage": @0x21},
            .eventType = 44, .angle = 0.0, .hasEvent = YES,
        }};
        setServices(usageOnly, 1);
        angle = readHinge(client);
        NSCAssert(angle && fabs(angle.doubleValue - 0.0) < 1e-6, @"0xFF0C:0x21 hinge usage pair must be read, got %@", angle);

        // 5. Composite DeviceUsagePairs and Pass-2 vendor/virtual event-44 fallback
        FakeService pairsOnly[] = {{
            .properties = @{
                @"Product": @"CompositeSensorHub",
                @"DeviceUsagePairs": @[@{@"DeviceUsagePage": @0xFF0C, @"DeviceUsage": @0x21}],
            },
            .eventType = 44, .angle = 88.0, .hasEvent = YES,
        }};
        setServices(pairsOnly, 1);
        angle = readHinge(client);
        NSCAssert(angle && fabs(angle.doubleValue - 88.0) < 1e-6, @"DeviceUsagePairs 0xFF0C:0x21 must be read, got %@", angle);

        FakeService vendorFallback[] = {{
            .properties = @{@"Product": @"AppleFoldableHinge", @"Transport": @"Virtual", @"PrimaryUsagePage": @0xFF0C, @"PrimaryUsage": @0x29},
            .eventType = 44, .angle = 142.5, .hasEvent = YES,
        }};
        setServices(vendorFallback, 1);
        angle = readHinge(client);
        NSCAssert(angle && fabs(angle.doubleValue - 142.5) < 1e-6, @"vendor/virtual event-44 fallback must be read, got %@", angle);

        puts("Display observer hinge self-test passed");
    }
    return 0;
}
