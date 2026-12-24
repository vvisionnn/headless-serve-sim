#define main deviceMotionMain
#import "../Sources/SimDeviceMotion/sim-device-motion.m"
#undef main

typedef struct {
    NSDictionary *properties;
    uint32_t eventType;
    double angle;
    uint64_t timestamp;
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
uint64_t IOHIDEventGetTimeStamp(IOHIDEventRef event) { return eventPayload(event)->timestamp; }

static void setServices(FakeService *items, size_t count) {
    NSMutableArray<NSValue *> *list = [NSMutableArray arrayWithCapacity:count];
    for (size_t i = 0; i < count; i++) [list addObject:[NSValue valueWithPointer:&items[i]]];
    fakeServices = list;
}

int main(void) {
    @autoreleasepool {
        IOHIDEventSystemClientRef client = (IOHIDEventSystemClientRef)0x1;
        uint64_t now = mach_absolute_time();

        // 1. iOS 27.0-27.2 legacy CoreMotion_DeviceStateRelay_Crane service
        FakeService legacy[] = {{
            .properties = @{@"Product": @"CoreMotion_DeviceStateRelay_Crane"},
            .eventType = 44, .angle = 123.5, .timestamp = now, .hasEvent = YES,
        }};
        setServices(legacy, 1);
        NSNumber *age = nil;
        NSNumber *angle = readAngle(client, &age);
        NSCAssert(angle && fabs(angle.doubleValue - 123.5) < 1e-6, @"legacy DeviceStateRelay_Crane must be read");
        NSCAssert(age != nil && age.doubleValue >= 0, @"legacy hinge ageMs must be reported");

        // 2. iOS 27.3 CoreMotion_MagicPoseRelay_Crane alongside sibling MagicPoseVirtual (event type 1)
        FakeService ios273[] = {
            {
                .properties = @{@"Product": @"CoreMotion_MagicPoseRelay_MagicPoseVirtual", @"PrimaryUsagePage": @0xFF0C, @"PrimaryUsage": @0x22},
                .eventType = 1, .angle = 65292.0, .timestamp = now, .hasEvent = YES,
            },
            {
                .properties = @{@"Product": @"Gamepad", @"PrimaryUsagePage": @1, @"PrimaryUsage": @5},
                .eventType = 0, .angle = 0, .timestamp = 0, .hasEvent = NO,
            },
            {
                .properties = @{@"Product": @"CoreMotion_MagicPoseRelay_Crane", @"PrimaryUsagePage": @0xFF0C, @"PrimaryUsage": @0x21},
                .eventType = 44, .angle = 180.0, .timestamp = now, .hasEvent = YES,
            },
        };
        setServices(ios273, 3);
        age = nil;
        angle = readAngle(client, &age);
        NSCAssert(angle && fabs(angle.doubleValue - 180.0) < 1e-6, @"iOS 27.3 MagicPoseRelay_Crane must be read, got %@", angle);

        // 3. Future renamed product matching Apple Vendor Motion hinge usage pair (0xFF0C:0x21)
        FakeService usageOnly[] = {{
            .properties = @{@"Product": @"CoreMotion_FutureSensor_Hinge", @"PrimaryUsagePage": @0xFF0C, @"PrimaryUsage": @0x21},
            .eventType = 44, .angle = 45.25, .timestamp = now, .hasEvent = YES,
        }};
        setServices(usageOnly, 1);
        angle = readAngle(client, &age);
        NSCAssert(angle && fabs(angle.doubleValue - 45.25) < 1e-6, @"0xFF0C:0x21 hinge usage pair must be read even if Product changes, got %@", angle);

        // 3b. Composite HID service exposing 0xFF0C:0x21 only via DeviceUsagePairs
        FakeService usagePairsOnly[] = {{
            .properties = @{
                @"Product": @"CompositeSensorHub",
                @"PrimaryUsagePage": @0xFF00,
                @"PrimaryUsage": @1,
                @"DeviceUsagePairs": @[
                    @{@"DeviceUsagePage": @0xFF00, @"DeviceUsage": @1},
                    @{@"DeviceUsagePage": @0xFF0C, @"DeviceUsage": @0x21},
                ],
            },
            .eventType = 44, .angle = 67.5, .timestamp = now, .hasEvent = YES,
        }};
        setServices(usagePairsOnly, 1);
        angle = readAngle(client, &age);
        NSCAssert(angle && fabs(angle.doubleValue - 67.5) < 1e-6, @"DeviceUsagePairs 0xFF0C:0x21 must be read, got %@", angle);

        // 3c. Future OS renaming both Product and usage while keeping a vendor/virtual event-44 hinge service
        FakeService futureVendor[] = {{
            .properties = @{@"Product": @"AppleFoldableHinge", @"Transport": @"Virtual", @"PrimaryUsagePage": @0xFF0C, @"PrimaryUsage": @0x29},
            .eventType = 44, .angle = 104.0, .timestamp = now, .hasEvent = YES,
        }};
        setServices(futureVendor, 1);
        angle = readAngle(client, &age);
        NSCAssert(angle && fabs(angle.doubleValue - 104.0) < 1e-6, @"vendor/virtual event-44 fallback must read future renamed hinge service, got %@", angle);

        // 3d. Pass-1 known hinge service takes priority over a Pass-2 generic vendor event-44 service
        FakeService priority[] = {
            {
                .properties = @{@"Product": @"OtherVendorSensor", @"PrimaryUsagePage": @0xFF00, @"PrimaryUsage": @0x99},
                .eventType = 44, .angle = 12.0, .timestamp = now, .hasEvent = YES,
            },
            {
                .properties = @{@"Product": @"CoreMotion_MagicPoseRelay_Crane", @"PrimaryUsagePage": @0xFF0C, @"PrimaryUsage": @0x21},
                .eventType = 44, .angle = 155.0, .timestamp = now, .hasEvent = YES,
            },
        };
        setServices(priority, 2);
        angle = readAngle(client, &age);
        NSCAssert(angle && fabs(angle.doubleValue - 155.0) < 1e-6, @"known hinge service must take priority over Pass-2 fallback, got %@", angle);

        // 4. First matching service has no valid event; second matching service has a valid hinge event
        FakeService fallback[] = {
            {
                .properties = @{@"Product": @"CoreMotion_MagicPoseRelay_Crane", @"PrimaryUsagePage": @0xFF0C, @"PrimaryUsage": @0x21},
                .eventType = 1, .angle = 0, .timestamp = now, .hasEvent = YES,
            },
            {
                .properties = @{@"Product": @"CoreMotion_MagicPoseRelay_Crane", @"PrimaryUsagePage": @0xFF0C, @"PrimaryUsage": @0x21},
                .eventType = 44, .angle = 90.0, .timestamp = now, .hasEvent = YES,
            },
        };
        setServices(fallback, 2);
        angle = readAngle(client, &age);
        NSCAssert(angle && fabs(angle.doubleValue - 90.0) < 1e-6, @"must continue past non-type-44 matching service, got %@", angle);

        // 5. Out-of-range or NaN angle must be rejected
        FakeService badRange[] = {{
            .properties = @{@"Product": @"CoreMotion_MagicPoseRelay_Crane", @"PrimaryUsagePage": @0xFF0C, @"PrimaryUsage": @0x21},
            .eventType = 44, .angle = 181.0, .timestamp = now, .hasEvent = YES,
        }};
        setServices(badRange, 1);
        angle = readAngle(client, &age);
        NSCAssert(angle == nil, @"out-of-range angle must be rejected");

        // 6. Non-Duo simulator (no hinge service) returns nil
        FakeService nonDuo[] = {{
            .properties = @{@"Product": @"Gamepad", @"PrimaryUsagePage": @1, @"PrimaryUsage": @5},
            .eventType = 44, .angle = 90.0, .timestamp = now, .hasEvent = YES,
        }};
        setServices(nonDuo, 1);
        angle = readAngle(client, &age);
        NSCAssert(angle == nil, @"non-hinge service must not be read");

        puts("Device motion hinge self-test passed");
    }
    return 0;
}
